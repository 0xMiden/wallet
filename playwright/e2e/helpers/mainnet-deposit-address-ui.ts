/**
 * The wallet side of the mainnet deposit-address job: the Deposit page in its deposit-address form, read and driven
 * only through test ids, the store and extension storage. No step selects by translated text.
 */
import { expect, type Page } from '@playwright/test';

import { openDepositPage } from './deposit-address-ui';
import { readTransactionRowsWithBytes, type JsonValue } from './history';
import type { DepositAddressLeg } from './mainnet-deposit-address-plan';
import type { GuardianAwareWalletPage } from '../fixtures/two-wallets';

const STEP_MS = 120_000;

/** The relay address of the current account, in lower case, from the store. An error when the account has none. */
export async function currentRelayAddress(page: Page): Promise<string> {
  const address = await page.evaluate(() => {
    const store: { getState?: () => { currentAccount?: { relayEvmAddress?: string } | null } } | undefined =
      Reflect.get(globalThis, '__TEST_STORE__');
    return store?.getState?.().currentAccount?.relayEvmAddress ?? null;
  });
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error('The plain account has no relay address');
  }
  return address.toLowerCase();
}

/** The public key of the current account, from the store. */
export async function currentAccountPublicKey(page: Page): Promise<string> {
  const key = await page.evaluate(() => {
    const store: { getState?: () => { currentAccount?: { publicKey?: string } | null } } | undefined = Reflect.get(
      globalThis,
      '__TEST_STORE__'
    );
    return store?.getState?.().currentAccount?.publicKey ?? null;
  });
  if (typeof key !== 'string' || key === '') throw new Error('The wallet has no current account');
  return key;
}

/** A holding of the current account: base units and decimals of the store row with `symbol`, 0 when there is none. */
export async function vaultHolding(page: Page, symbol: string): Promise<{ baseUnits: bigint; decimals: number }> {
  const rows = await page.evaluate(wanted => {
    const store:
      | {
          getState?: () => {
            currentAccount?: { publicKey?: string } | null;
            balances?: Record<string, Array<{ balance?: number; metadata?: { symbol?: string; decimals?: number } }>>;
          };
        }
      | undefined = Reflect.get(globalThis, '__TEST_STORE__');
    const state = store?.getState?.();
    const account = state?.currentAccount?.publicKey;
    const list = account === undefined ? [] : (state?.balances?.[account] ?? []);
    return list
      .filter(row => (row.metadata?.symbol ?? '').toLowerCase() === wanted)
      .map(row => ({ balance: row.balance ?? 0, decimals: row.metadata?.decimals ?? -1 }));
  }, symbol.toLowerCase());
  const [row, ...rest] = rows;
  if (row === undefined) return { baseUnits: 0n, decimals: -1 };
  if (rest.length > 0) throw new Error(`The account has two ${symbol} rows`);
  if (!Number.isInteger(row.decimals) || row.decimals < 0) throw new Error(`The ${symbol} row has no decimals`);
  const scaled = row.balance * 10 ** row.decimals;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded) || Math.abs(scaled - rounded) > 1e-6) {
    throw new Error(`The ${symbol} balance does not give exact base units`);
  }
  return { baseUnits: BigInt(rounded), decimals: row.decimals };
}

/** Thrown when the Deposit page does not show the deposit-address form; `cause` is the page's `data-cause`. */
export class DepositAddressUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`The deposit-address form is not available: ${reason}`);
    this.name = 'DepositAddressUnavailableError';
  }
}

/**
 * Opens the Deposit page in a new side panel tab, waits for the deposit-address form and returns the tab. Every step of
 * the form runs on it, and the caller closes it. On the extension's full page `/bridge/deposit` is the Command bridge.
 */
export async function openDepositAddressForm(wallet: GuardianAwareWalletPage): Promise<Page> {
  const page = await openDepositPage(wallet);
  const flow = page.getByTestId('deposit-relay-flow');
  const unavailable = page.getByTestId('deposit-unavailable');
  await expect(flow.or(unavailable)).toBeVisible({ timeout: STEP_MS });
  if (await unavailable.isVisible()) {
    throw new DepositAddressUnavailableError((await unavailable.getAttribute('data-cause')) ?? 'unknown');
  }
  await expect(page.getByTestId('deposit-amount-input')).toBeVisible({ timeout: STEP_MS });
  return page;
}

/**
 * Picks the token and route of `leg`, types `amountText`, reviews and confirms, and waits for the address step. The
 * token is found by its symbol in the sheet's search and then by its test id (`<chainId>:<tokenKey>`).
 */
export async function reviewDepositAddressLeg(page: Page, leg: DepositAddressLeg, amountText: string): Promise<void> {
  await page.getByTestId('deposit-token-selector').click();
  await expect(page.getByTestId('deposit-token-sheet')).toBeVisible({ timeout: STEP_MS });
  await page.getByTestId('deposit-token-search').fill(leg.token.symbol);
  await page.getByTestId(`deposit-token-${leg.chainId}:${leg.tokenKey}`).click();
  await expect(page.getByTestId('deposit-token-sheet')).toBeHidden({ timeout: STEP_MS });
  const change = page.getByTestId('deposit-route-change');
  // A token with one route shows no route control. With more than one, pick the route of the leg. These are steps of
  // the form, not checks: each wait throws when its sheet does not open or close.
  if (await change.isVisible()) {
    const sheet = page.getByTestId('deposit-route-sheet');
    await change.click();
    await sheet.waitFor({ state: 'visible', timeout: STEP_MS });
    await page.getByTestId(`deposit-route-${leg.route}`).click();
    await sheet.waitFor({ state: 'hidden', timeout: STEP_MS });
  }
  await page.getByTestId('deposit-amount-input').fill(amountText);
  const review = page.getByTestId('deposit-amount-review');
  await expect(review).toBeEnabled({ timeout: STEP_MS });
  await review.click();
  const knob = page.getByTestId('deposit-review-slide-knob');
  await expect(knob).toBeVisible({ timeout: STEP_MS });
  await knob.focus();
  await knob.press('Enter');
  await expect(page.getByTestId('deposit-address-lines')).toBeVisible({ timeout: STEP_MS });
}

/** The address that the address step shows, joined from its lines, in lower case. */
export async function shownDepositAddress(page: Page): Promise<string> {
  const text = (await page.getByTestId('deposit-address-lines').innerText()).replace(/\s+/g, '');
  if (!/^0x[0-9a-fA-F]{40}$/.test(text)) throw new Error('The address step does not show an EVM address');
  return text.toLowerCase();
}

export interface StoredPendingDeposit {
  address: string;
  chainId: number;
  route: string;
  tokenAddress: string;
  amountBaseUnits: string;
  /** `deduct` mode: the part of the amount that the review keeps for the relay fee. A higher fee is refused. */
  feeReserveBaseUnits?: string;
}

/** The pending deposits that the review stored for `accountPublicKey` (`relay_pending_deposits_v1:<key>`). */
export async function storedPendingDeposits(page: Page, accountPublicKey: string): Promise<StoredPendingDeposit[]> {
  // The extension keeps wallet storage in `chrome.storage.local`.
  const raw: unknown = await page.evaluate(async key => {
    const chromeApi: { storage?: { local?: { get?: (key: string) => Promise<Record<string, unknown>> } } } =
      Reflect.get(globalThis, 'chrome') ?? {};
    const answer = await chromeApi.storage?.local?.get?.(key);
    return answer?.[key] ?? null;
  }, `relay_pending_deposits_v1:${accountPublicKey}`);
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(entry => {
    if (typeof entry !== 'object' || entry === null) return [];
    const field = (name: string): unknown => Reflect.get(entry, name);
    const token = field('token');
    const address = field('address');
    const chainId = field('chainId');
    const route = field('route');
    const amount = field('amountBaseUnits');
    const reserve = field('feeReserveBaseUnits');
    const tokenAddress = typeof token === 'object' && token !== null ? Reflect.get(token, 'address') : undefined;
    if (
      typeof address !== 'string' ||
      typeof chainId !== 'number' ||
      typeof route !== 'string' ||
      typeof amount !== 'string' ||
      typeof tokenAddress !== 'string'
    ) {
      return [];
    }
    return [
      {
        address: address.toLowerCase(),
        chainId,
        route,
        tokenAddress: tokenAddress.toLowerCase(),
        amountBaseUnits: amount,
        feeReserveBaseUnits: typeof reserve === 'string' ? reserve : undefined
      }
    ];
  });
}

export type AddressStepState = 'processing' | 'success' | 'failed' | 'partial' | 'waiting';

/** The screens after the waiting address step, in the order they are read: the first one shown wins. */
const STEP_SCREENS: ReadonlyArray<[testId: string, state: AddressStepState]> = [
  ['deposit-success', 'success'],
  ['deposit-processing-failed', 'failed'],
  ['deposit-processing', 'processing'],
  ['deposit-address-failed', 'failed'],
  ['deposit-address-partial', 'partial']
];

/** What the deposit screen shows now. */
export async function addressStepState(page: Page): Promise<AddressStepState> {
  for (const [testId, state] of STEP_SCREENS) {
    if (await page.getByTestId(testId).isVisible()) return state;
  }
  return 'waiting';
}

/**
 * Waits until the screen leaves the waiting address step (the wallet reads the relay address every 10 seconds and
 * starts the bridge by itself), or `timeoutMs` passes.
 */
export async function waitForDepositStart(page: Page, timeoutMs: number): Promise<AddressStepState> {
  // One locator for every screen after the waiting step: the wait ends when the first of them shows.
  const anyScreen = STEP_SCREENS.map(([testId]) => page.getByTestId(testId)).reduce((any, screen) => any.or(screen));
  // A timeout is not an error here: the caller reads `waiting` and decides.
  await anyScreen
    .first()
    .waitFor({ state: 'visible', timeout: timeoutMs })
    .catch(() => undefined);
  return addressStepState(page);
}

export interface BridgedReceiveRow {
  id: string;
  provider?: string;
  sourceAddress?: string;
  sourceChainId?: number;
  evmTxHash?: string;
  relayJobId?: string;
}

function text(source: { [key: string]: JsonValue } | undefined, key: string): string | undefined {
  const value = source?.[key];
  return typeof value === 'string' ? value : undefined;
}

/** The bridged-receive rows whose source is `relayAddress` on `chainId`, newest first. */
export async function relayReceiveRows(
  page: Page,
  relayAddress: string,
  chainId: number
): Promise<BridgedReceiveRow[]> {
  const rows = await readTransactionRowsWithBytes(page, 'bridged-receive');
  // The table keeps rows in id order, not time order: the newest row is the one that started last.
  const started = new Map(rows.map(row => [row.id, row.processingStartedAt ?? 0]));
  return rows
    .map((row): BridgedReceiveRow => {
      const extra = row.extraInputs;
      const job = extra?.relayJob;
      const relayJob = typeof job === 'object' && job !== null && !Array.isArray(job) ? job : undefined;
      const chain = extra?.sourceChainId;
      return {
        id: row.id,
        provider: text(extra, 'provider'),
        sourceAddress: text(extra, 'sourceAddress')?.toLowerCase(),
        sourceChainId: typeof chain === 'number' ? chain : undefined,
        evmTxHash: text(extra, 'evmTxHash'),
        relayJobId: text(relayJob, 'id')
      };
    })
    .filter(row => row.sourceAddress === relayAddress && row.sourceChainId === chainId)
    .sort((a, b) => (started.get(b.id) ?? 0) - (started.get(a.id) ?? 0));
}
