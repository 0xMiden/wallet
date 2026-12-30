import { expect, type Locator, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { formatUnits, parseUnits, type Hash } from 'viem';

import { commandSendForm, confirmCommandSendReview, openCommandSendDetails } from './command-send';
import { SEPOLIA_NETWORK, selectSendNetwork, type FieldNetwork } from './contact-network';
import { captureEpochTraffic, fastFeeExpectation, waitForFastQuote } from './epoch-quote';
import {
  isOwnTransactionRow,
  readTransactionRowsWithBytes,
  type JsonValue,
  type TransactionRowSnapshot
} from './history';
import type { MidenCli } from './miden-cli';
import { swOf } from './swap';
import {
  ARC_PAYOUT,
  ETHEREUM_SEPOLIA_PAYOUT,
  minimumUsdcxPayout,
  redactProjectId,
  SEPOLIA_MIN_BURN_UNITS,
  USDCX_DECIMALS,
  USDCX_DESTINATIONS,
  type PayoutChain
} from './usdcx-constants';
import type { ChromeWalletPageApi } from './wallet-page';
import type { TimelineRecorder } from '../harness/timeline-recorder';

/**
 * Driver for the cross-chain bridge E2E suite (Miden -> EVM, "Fast"/Epoch route).
 *
 * The Fast route needs NO connected EVM wallet: the wallet mints a Miden P2IDE
 * note to the Epoch allocator, and the hosted solver fulfils the EVM leg,
 * delivering USDC to the destination address on Sepolia (see
 * `src/lib/epoch/epoch-send.ts`). So this driver only:
 *   - `fundBridgeToken` — mints a fresh faucet token into the wallet (self-mint,
 *     like the swap suite; the Epoch allocator prices any Miden token).
 *   - `bridgeOutFast` — drives the real Send UI: 0x recipient -> Sepolia network ->
 *     token + amount -> Fast route -> review submit.
 *   - `readBridgedSendRows` — reads the `bridged-send` activity row(s) to assert
 *     the Miden leg completed.
 * The Sepolia-side proof (USDC actually arrived) lives in `./sepolia`.
 */

type Wallet = ChromeWalletPageApi;

export interface FundBridgeTokenOptions {
  /** Faucet/token symbol shown in the send token picker. */
  symbol: string;
  /** Token decimals. 6 keeps `bridgeOutFast('1')` a small ~1-USDC solver fill. */
  decimals?: number;
  /** Base units minted to the wallet (default 1e9 = 1000 tokens @ 6dp). */
  amount?: number;
  /** Balance-wait/claim budget (default 150s). */
  balanceTimeoutMs?: number;
}

export interface FundedBridgeToken {
  symbol: string;
  /** hex faucet id as the CLI reports it. */
  faucetHex: string;
  decimals: number;
}

/**
 * Mint a fresh faucet token into the wallet so it has something to bridge. The
 * wallet must already be created. Mirrors the swap suite's `fundSwapPair`, but
 * single-sided (there is no counterparty — the Epoch solver is).
 */
export async function fundBridgeToken(
  midenCli: MidenCli,
  wallet: Wallet,
  opts: FundBridgeTokenOptions,
  timeline?: TimelineRecorder
): Promise<FundedBridgeToken> {
  const decimals = opts.decimals ?? 6;
  const amount = opts.amount ?? 1_000_000_000;
  const timeout = opts.balanceTimeoutMs ?? 150_000;

  await midenCli.init();
  const faucetHex = await midenCli.createFaucet(opts.symbol, decimals);
  const addr = await wallet.getAccountAddress();
  await midenCli.mint(faucetHex, addr, amount, 'public');
  await midenCli.sync();

  await wallet.waitForBalanceAbove(0, timeout, timeline);
  await wallet.claimAllNotes(timeout);

  return { symbol: opts.symbol, faucetHex, decimals };
}

export interface BridgeOutFastOptions {
  /** EVM (0x) recipient — also the Epoch intent sponsor; no connected wallet needed. */
  destAddress: `0x${string}`;
  /** Symbol of the funded token to bridge (matches `fundBridgeToken`). */
  tokenSymbol: string;
  /** Human amount to bridge, as typed in the UI (e.g. '1'). */
  amount: string;
  /** Per-step timeout (default 30s). */
  stepTimeoutMs?: number;
  /** How long to wait for the live Epoch quote before the route can be confirmed (default 60s). */
  quoteTimeoutMs?: number;
}

/**
 * Drive the real Send flow to bridge a token to a 0x address via the Fast (Epoch)
 * route, ending on the generating-transaction screen. UI-only — every step goes
 * through the same widgets a user taps.
 */
export async function bridgeOutFast(wallet: Wallet, opts: BridgeOutFastOptions): Promise<void> {
  const { page, extensionId } = wallet;
  const step = opts.stepTimeoutMs ?? 30_000;
  // Record Epoch HTTP from the very start so a quote failure can name the status
  // and body rather than just timing out.
  const epochTraffic = captureEpochTraffic(page);

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/send`);
  const flow = await commandSendForm(page, step);

  // Recipient: a 0x address flips the flow to cross-chain and reveals the network field.
  await flow.getByTestId('send-recipient-input').fill(opts.destAddress);
  await selectSendNetwork(page, SEPOLIA_NETWORK, step);

  // Pick the funded token and enter the amount in the same Command form.
  await flow.getByTestId('send-token-selector').click({ timeout: step });
  await page.getByTestId(`send-token-${opts.tokenSymbol}`).click({ timeout: step });
  await flow.getByTestId('send-amount-input').fill(opts.amount);
  const details = await openCommandSendDetails(page, step);

  // Route: Fast (Epoch) is the default. Selecting it explicitly guards against a
  // default change. The confirm button is never disabled, so gate on the real
  // signal: the forward quote actually resolving.
  //
  // We assert on the QUOTE STATE, not on the "$" the fee renders. `fastFeeUsd` is
  // undefined for three unrelated reasons — not a bridge route, no token, no quote
  // — and all three paint the same "—", so a text assertion cannot say which
  // happened, and `$0.00` from a missing fiat price would pass it. On failure this
  // reports the hook's own error plus the Epoch HTTP status/body.
  await expect(details.getByTestId('bridge-route-fast')).toBeVisible({ timeout: step });
  await details.getByTestId('bridge-route-fast').click();
  const quote = await waitForFastQuote(page, epochTraffic, { timeoutMs: opts.quoteTimeoutMs ?? 60_000 });
  // The fee the user sees must also render - the quote resolving in state while the
  // card still shows "—" is a real (and otherwise invisible) UI regression. An unpriced
  // token is the exception: its fee is not invented, so the card keeps the placeholder.
  const feeCase = fastFeeExpectation(quote.fiatPrice);
  const fastCardText = {
    fee: {
      pattern: /\$/,
      message: `priced token (fiatPrice ${quote.fiatPrice}): quote resolved (${quote.amount} ${quote.symbol}) but the Fast card shows no "$" fee`
    },
    placeholder: {
      pattern: /^[^$]*—[^$]*$/,
      message: `unpriced token (fiatPrice ${quote.fiatPrice ?? 'null'}): the Fast card must show the "—" placeholder and no "$" fee`
    }
  }[feeCase];
  await expect(details.getByTestId('bridge-route-fast'), fastCardText.message).toHaveText(fastCardText.pattern, {
    timeout: 15_000
  });
  await confirmCommandSendReview(page, step);

  // Review -> submit -> generating-transaction.
  await page.getByTestId('send-review-submit').click({ timeout: step });
  await page.waitForURL(/generating-transaction/, { timeout: 60_000 });
}

export interface BridgeOutSlowOptions {
  /** EVM (0x) recipient of the bridged asset. */
  destAddress: `0x${string}`;
  /** Symbol of the funded bridgeable token (matches `fundBridgeToken`). */
  tokenSymbol: string;
  /** Human amount to bridge, as typed in the UI (e.g. '1'). */
  amount: string;
  /** Per-step timeout (default 30s). */
  stepTimeoutMs?: number;
  /** Destination network. The testnet suites leave this unset and stay on Sepolia. */
  network?: FieldNetwork;
}

const STEP_TIMEOUT_MS = 30_000;
// The route step reads the real bridge registry: up to two 15 s RPC attempts.
const REGISTRY_READ_TIMEOUT_MS = 60_000;

/**
 * Open Command's cross-chain route details after choosing a 0x recipient, network, token and amount.
 * UI-only, like `bridgeOutFast`.
 */
export async function openCommandBridgeRoute(wallet: Wallet, opts: BridgeOutSlowOptions): Promise<void> {
  const { page, extensionId } = wallet;
  const step = opts.stepTimeoutMs ?? STEP_TIMEOUT_MS;

  await page.goto(`chrome-extension://${extensionId}/fullpage.html#/send`);
  const flow = await commandSendForm(page, step);

  // Recipient: a 0x address flips the flow to cross-chain and reveals the network field.
  await flow.getByTestId('send-recipient-input').fill(opts.destAddress);
  await selectSendNetwork(page, opts.network ?? SEPOLIA_NETWORK, step);

  // Pick the funded token and type the amount in Command.
  await flow.getByTestId('send-token-selector').click({ timeout: step });
  await page.getByTestId(`send-token-${opts.tokenSymbol}`).click({ timeout: step });
  await flow.getByTestId('send-amount-input').fill(opts.amount);

  const details = await openCommandSendDetails(page, step);
  await expect(details.getByTestId('bridge-route-slow')).toBeVisible({ timeout: step });
}

/**
 * On the current route step, the bridge registry refuses the token: Slow is
 * disabled and the notice says so. A registry read that throws shows the
 * check-failed copy instead, which this assertion names.
 */
export async function expectSlowRouteUnsupported(wallet: Wallet): Promise<void> {
  const details = wallet.page.getByTestId('command-details');
  await expect(
    details.getByRole('status'),
    'the registry must refuse this token; "Could not check this token" means the registry read threw'
  ).toHaveText('This token does not support the Slow route.', { timeout: REGISTRY_READ_TIMEOUT_MS });
  await expect(details.getByTestId('bridge-route-slow')).toBeDisabled();
}

/** Minimize Command to remount the route registry check after the E2E allowlist changes. */
export async function minimizeCommandBridge(wallet: Wallet): Promise<void> {
  await wallet.page.getByTestId('command-workbench').getByRole('button', { name: 'Minimize' }).click({
    timeout: STEP_TIMEOUT_MS
  });
  await expect(wallet.page.getByTestId('command-shell')).toBeVisible({ timeout: STEP_TIMEOUT_MS });
  await expect(wallet.page.getByTestId('command-workbench')).toHaveCount(0);
}

/** The real registry approves the bridge's own faucet: the one check of the approving branch against a node. */
export async function expectRegistryApproves(page: Page, faucetHex: string): Promise<void> {
  const approved = await page.evaluate(async faucetRef => {
    const hook: unknown = Reflect.get(globalThis, '__TEST_CHECK_AGGLAYER_FAUCET__');
    if (typeof hook !== 'function') {
      throw new Error('__TEST_CHECK_AGGLAYER_FAUCET__ is missing: the wallet was not built with MIDEN_E2E_TEST=true');
    }
    return hook(faucetRef);
  }, faucetHex);
  expect(
    approved,
    'the bridge registry must approve its own faucet; false means the registry key layout or flag index is wrong'
  ).toBe(true);
}

/**
 * Allowlist a runtime-created faucet for the Slow route through the E2E-only
 * page hook. The entry lives in the page's memory: a reload drops it.
 */
export async function allowAgglayerFaucetForE2E(page: Page, faucetHex: string): Promise<void> {
  await page.evaluate(async faucetRef => {
    const hook: unknown = Reflect.get(globalThis, '__TEST_ALLOW_AGGLAYER_FAUCET__');
    if (typeof hook !== 'function') {
      throw new Error('__TEST_ALLOW_AGGLAYER_FAUCET__ is missing: the wallet was not built with MIDEN_E2E_TEST=true');
    }
    await hook(faucetRef);
  }, faucetHex);
}

/** Reopen the saved Command draft so a fresh route check sees the updated allowlist. */
export async function reopenCommandBridge(wallet: Wallet, recipient: string, amount: string): Promise<void> {
  await wallet.navigateTo('/send');
  const form = await commandSendForm(wallet.page, STEP_TIMEOUT_MS);
  await expect(form.getByTestId('send-recipient-input')).toHaveValue(recipient);
  await expect(form.getByTestId('send-amount-input')).toHaveValue(amount);
  const details = await openCommandSendDetails(wallet.page, STEP_TIMEOUT_MS);
  await expect(details.getByTestId('bridge-route-slow')).toBeVisible({ timeout: STEP_TIMEOUT_MS });
}

/**
 * In Command's route details, take Slow and submit through review, ending on the
 * generating-transaction screen. Slow is enabled only for a token the bridge
 * registry lists or one allowlisted with `allowAgglayerFaucetForE2E`.
 */
export async function selectSlowAndSubmit(wallet: Wallet, stepTimeoutMs = STEP_TIMEOUT_MS): Promise<void> {
  const { page } = wallet;
  const details = page.getByTestId('command-details');

  await expect(details.getByTestId('bridge-route-slow')).toBeEnabled({ timeout: REGISTRY_READ_TIMEOUT_MS });
  await details.getByTestId('bridge-route-slow').click();
  await confirmCommandSendReview(page, stepTimeoutMs);

  // Review -> submit -> generating-transaction.
  await page.getByTestId('send-review-submit').click({ timeout: stepTimeoutMs });
  await page.waitForURL(/generating-transaction/, { timeout: 60_000 });
}

/**
 * Drive the real Send flow to bridge a token to a 0x address via the Slow
 * (AggLayer) route. Unlike Fast, there is NO live quote: the Slow card shows a
 * fixed "no fee". Slow is enabled for a token the bridge registry lists or one
 * allowlisted with `allowAgglayerFaucetForE2E`; for any other token this fails.
 */
export async function bridgeOutSlow(wallet: Wallet, opts: BridgeOutSlowOptions): Promise<void> {
  await openCommandBridgeRoute(wallet, opts);
  await selectSlowAndSubmit(wallet, opts.stepTimeoutMs);
}

/** A destination USDC balance a USDCx burn row saved, six-decimal base units and the block it was read at. */
export interface UsdcxBalanceSnapshotRow {
  balance: string;
  blockNumber: string;
}

/** The Circle payout the wallet recorded and any details saved by older wallets. */
export interface UsdcxPayoutRow {
  transactionHash?: string;
  blockNumber?: string;
  value?: string;
}

export interface UsdcxBurnRow {
  noteId: string;
  destinationDomain: number;
  /** 'pending' | 'consuming' | 'confirmed' | 'discarded'. */
  phase: string;
  lastError?: string;
  /** Read by older wallets before the burn was queued. */
  destinationBalanceBefore?: UsdcxBalanceSnapshotRow;
  /** The balance that met the expected payout: how the wallet confirmed a burn before it read the payout mint. */
  destinationBalanceConfirmed?: UsdcxBalanceSnapshotRow;
  /** The wallet's saved Circle confirmation. */
  payout?: UsdcxPayoutRow;
  /** The latest revision from the Miden withdrawal lookup. */
  withdrawalRevision?: number;
  attemptCount?: number;
  lastAttemptBlockNum?: number;
}

export interface BridgedSendExtraInputsRow {
  usdcxBurn?: UsdcxBurnRow;
  /** The 0x recipient. */
  destinationAddress?: string;
  /** The destination's EVM chain id (or the L1 bridge's network id for agglayer). */
  destinationNetwork?: number;
  intentNonce?: string;
  outputAmount?: string;
  evmTxHash?: string;
  /** 'agglayer' (Slow) | 'epoch' (Fast) | 'usdcx'. */
  provider?: string;
  /** AggLayer L1 claim lifecycle: 'pending' | 'ready' | 'claimed'. */
  claimStatus?: string;
  /** AggLayer: the indexer tx_hash of the row's exit, stored when the B2AGG note is built. */
  agglayerExitTxHash?: string;
}

export interface BridgedSendRow {
  /** The Dexie row id, the `:txId` of the generating and history-details routes. */
  id: string;
  /** ITransactionStatus: Queued=0, GeneratingTransaction=1, Completed=2, Failed=3, Unconfirmed=4. */
  status: number;
  stage?: string;
  /** Wall-clock ms of each stage's first entry in the current attempt. */
  stageTimestamps?: Record<string, number>;
  /** User-facing failure reason on a Failed row. */
  error?: string;
  /** The underlying failure, before any friendly rewrite -- the one worth reading. */
  rawError?: string;
  displayMessage?: string;
  transactionId?: string;
  outputNoteIds?: string[];
  /** The request the row was queued with, as plain numbers: `page.evaluate` hands back JSON-safe values only. */
  requestBytes?: number[];
  /** Fee paid, base units as a decimal string; absent on a landed path, which records no fee. */
  feeAmount?: string;
  feeFaucetId?: string;
  completedAt?: number;
  /** The serialized `TransactionResult`, base64. The reaper releases it 10 min after `completedAt`. */
  resultBytes?: string;
  resultReleasedAt?: number;
  submitEvidence?: JsonValue[];
  restoredFromBackup?: boolean;
  recovered?: boolean;
  extraInputs?: BridgedSendExtraInputsRow;
}

export interface SentNoteShape {
  ok: boolean;
  error?: string;
  /** NoteType enum: Private=0, Public=1 (null if unreadable). */
  noteType?: number | null;
  isPublic?: boolean;
  /** The note script's MAST root (hex), for the P2ID/P2IDE discrimination below. */
  scriptRoot?: string;
  isP2id?: boolean;
  isP2ide?: boolean;
}

/**
 * Inspect a committed SENT note's visibility + script kind via the SW hook
 * `__TEST_INSPECT_SENT_NOTE__`. The Epoch bridge collateral note MUST be a
 * PUBLIC recallable P2IDE: the allocator can't read a private note ("not found
 * on-chain") and rejects a plain P2ID for having no recall window. This is the
 * on-chain guard for the guardian bridged-send path (#439).
 *
 * The hook runs a full `mc.syncState()` in the service worker before it reads,
 * so this call is UNBOUNDED by default — under load it can sit behind the WASM
 * lock for as long as a sync takes. Pass `timeoutMs` from any spec whose
 * `test.setTimeout` budget has to account for it: an unbounded call inside a
 * long chain burns the whole budget with nothing saying which step hung.
 */
export async function inspectSentNote(
  wallet: Wallet,
  noteId: string,
  opts: { timeoutMs?: number } = {}
): Promise<SentNoteShape> {
  const inspect = swOf(wallet).evaluate(
    (id: string) =>
      (
        globalThis as unknown as { __TEST_INSPECT_SENT_NOTE__: (n: string) => Promise<SentNoteShape> }
      ).__TEST_INSPECT_SENT_NOTE__(id),
    noteId
  ) as Promise<SentNoteShape>;

  if (opts.timeoutMs === undefined) return inspect;

  const timeoutMs = opts.timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      inspect,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `inspectSentNote(${noteId}) did not answer within ${timeoutMs}ms. The hook syncs the service ` +
                  `worker's WASM client before reading, so this is a stalled/blocked sync, not a missing note.`
              )
            ),
          timeoutMs
        );
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * All `bridged-send` rows in the wallet's Dexie `transactions` store, syncing
 * nothing (a pure read of already-persisted rows). A fresh wallet that has done
 * one bridge has exactly one. The read is history.ts's projection, so the
 * row's bigints and bytes arrive JSON-safe.
 */
export async function readBridgedSendRows(page: Page): Promise<BridgedSendRow[]> {
  return (await readTransactionRowsWithBytes(page, 'bridged-send')).map(bridgedSendRowOf);
}

type JsonObject = { [key: string]: JsonValue };

function objectField(source: JsonObject | undefined, key: string): JsonObject | undefined {
  const value = source?.[key];
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function stringField(source: JsonObject | undefined, key: string): string | undefined {
  const value = source?.[key];
  return typeof value === 'string' ? value : undefined;
}

function numberField(source: JsonObject | undefined, key: string): number | undefined {
  const value = source?.[key];
  return typeof value === 'number' ? value : undefined;
}

function balanceSnapshotOf(source: JsonObject | undefined): UsdcxBalanceSnapshotRow | undefined {
  const balance = stringField(source, 'balance');
  const blockNumber = stringField(source, 'blockNumber');
  return balance !== undefined && blockNumber !== undefined ? { balance, blockNumber } : undefined;
}

function payoutOf(source: JsonObject | undefined): UsdcxPayoutRow | undefined {
  const transactionHash = stringField(source, 'transactionHash');
  const blockNumber = stringField(source, 'blockNumber');
  const value = stringField(source, 'value');
  if (!source) return;
  if (blockNumber !== undefined && value !== undefined) return { transactionHash, blockNumber, value };
  return transactionHash === undefined ? {} : { transactionHash };
}

function usdcxBurnOf(source: JsonObject | undefined): UsdcxBurnRow | undefined {
  const noteId = stringField(source, 'noteId');
  const destinationDomain = numberField(source, 'destinationDomain');
  const phase = stringField(source, 'phase');
  if (noteId === undefined || destinationDomain === undefined || phase === undefined) return undefined;
  return {
    noteId,
    destinationDomain,
    phase,
    lastError: stringField(source, 'lastError'),
    destinationBalanceBefore: balanceSnapshotOf(objectField(source, 'destinationBalanceBefore')),
    destinationBalanceConfirmed: balanceSnapshotOf(objectField(source, 'destinationBalanceConfirmed')),
    payout: payoutOf(objectField(source, 'payout')),
    withdrawalRevision: numberField(objectField(source, 'withdrawal'), 'revision'),
    attemptCount: numberField(source, 'attemptCount'),
    lastAttemptBlockNum: numberField(source, 'lastAttemptBlockNum')
  };
}

/** One projected transaction row as a `BridgedSendRow`, keeping only the `extraInputs` fields the type names. */
export function bridgedSendRowOf(row: TransactionRowSnapshot): BridgedSendRow {
  const extra = row.extraInputs;
  return {
    id: row.id,
    status: row.status ?? -1,
    stage: row.stage,
    stageTimestamps: row.stageTimestamps,
    error: row.error,
    rawError: row.rawError,
    displayMessage: row.displayMessage,
    transactionId: row.transactionId,
    outputNoteIds: row.outputNoteIds,
    requestBytes: row.requestBytes,
    feeAmount: row.feeAmount,
    feeFaucetId: row.feeFaucetId,
    completedAt: row.completedAt,
    resultBytes: row.resultBytes,
    resultReleasedAt: row.resultReleasedAt,
    submitEvidence: row.submitEvidence,
    restoredFromBackup: row.restoredFromBackup,
    recovered: row.recovered,
    extraInputs:
      extra === undefined
        ? undefined
        : {
            usdcxBurn: usdcxBurnOf(objectField(extra, 'usdcxBurn')),
            destinationAddress: stringField(extra, 'destinationAddress'),
            destinationNetwork: numberField(extra, 'destinationNetwork'),
            intentNonce: stringField(extra, 'intentNonce'),
            outputAmount: stringField(extra, 'outputAmount'),
            evmTxHash: stringField(extra, 'evmTxHash'),
            provider: stringField(extra, 'provider'),
            claimStatus: stringField(extra, 'claimStatus'),
            agglayerExitTxHash: stringField(extra, 'agglayerExitTxHash')
          }
  };
}

const EN_LOCALE_PATH = path.resolve(__dirname, '../../../public/_locales/en/en.json');
let enMessages: Record<string, unknown> | undefined;

function readEnMessages(): Record<string, unknown> {
  const parsed: unknown = JSON.parse(fs.readFileSync(EN_LOCALE_PATH, 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`enText: ${EN_LOCALE_PATH} is not a flat JSON object`);
  }
  return Object.fromEntries(Object.entries(parsed));
}

/**
 * The English copy of `key` (public/_locales/en/en.json) with each `$name$` replaced by `values[name]`. Throws on a
 * missing key, on a value whose placeholder the copy does not have (an assertion built on it would pass against
 * stale copy), and on a placeholder left unreplaced.
 */
export function enText(key: string, values: Record<string, string> = {}): string {
  enMessages ??= readEnMessages();
  const template = enMessages[key];
  if (typeof template !== 'string') throw new Error(`enText: public/_locales/en/en.json has no "${key}"`);
  let text = template;
  for (const [name, value] of Object.entries(values)) {
    const placeholder = `$${name}$`;
    if (!template.includes(placeholder)) {
      throw new Error(`enText: "${key}" has no ${placeholder}; its English copy is ${JSON.stringify(template)}`);
    }
    text = text.split(placeholder).join(value);
  }
  const unreplaced = /\$[A-Za-z0-9_.]+\$/.exec(text);
  if (unreplaced) throw new Error(`enText: "${key}" still holds ${unreplaced[0]}; pass a value for it`);
  return text;
}

export interface CreateUsdcxBridgeReceiveArgs {
  accountId: string;
  /** Base units, as a decimal string. */
  amount: string;
  faucetId: string;
  sourceChainId: number;
  sourceAddress: string;
  sourceAmount: string;
  sourceSymbol: string;
  evmTxHash: Hash;
  /** An executor-route deposit: what runUsdcxExecutorDeposit wrote on its `submitting` step (usdcx-l2-deposit.ts). */
  usdcxRemoteRecipient?: string;
  cctp?: { sourceDomain: number; forwarded?: boolean; forwardFee?: string };
}

/**
 * A `usdcx` bridged-receive tracking row through the service worker's `__TEST_CREATE_BRIDGE_RECEIVE__`, which moves it
 * to `delivering` with `evmTxHash` as the deposit screen does. Returns the row id.
 */
export async function createUsdcxBridgeReceive(wallet: Wallet, args: CreateUsdcxBridgeReceiveArgs): Promise<string> {
  const id: unknown = await swOf(wallet).evaluate(async hookArgs => {
    const hook: unknown = Reflect.get(globalThis, '__TEST_CREATE_BRIDGE_RECEIVE__');
    if (typeof hook !== 'function') {
      throw new Error('__TEST_CREATE_BRIDGE_RECEIVE__ is missing: the wallet was not built with MIDEN_E2E_TEST=true');
    }
    return hook({ ...hookArgs, provider: 'usdcx' });
  }, args);
  if (typeof id !== 'string' || id === '') {
    throw new Error(`__TEST_CREATE_BRIDGE_RECEIVE__ returned ${JSON.stringify(id)}, not a row id`);
  }
  return id;
}

export type BridgeReceivePhase = 'submitting' | 'delivering' | 'ready' | 'received' | 'failed';

export type BridgeReceiveStateSnapshot = {
  found: boolean;
  phase?: BridgeReceivePhase;
  displayMessage?: string;
  status?: number;
  amount?: string;
  faucetId?: string;
  evmTxHash?: string;
  error?: string;
  midenNoteId?: string;
  sourceChainId?: number;
  usdcxRemoteRecipient?: string;
  /** The Arc transaction the row took as its execute: Circle's forward, on the executor route. */
  usdcxExecuteTxHash?: string;
  /** Unix seconds the row first reached `ready`. */
  readyAt?: number;
  /** Whether the burn paid Circle's forward fee: an executor-route deposit's forwarded CCTP leg. */
  cctpForwarded?: boolean;
  /** The quoted fee that burn paid on top of the amount, source USDC base units. */
  cctpForwardFee?: string;
};

function isBridgeReceivePhase(value: unknown): value is BridgeReceivePhase {
  return (
    value === 'submitting' || value === 'delivering' || value === 'ready' || value === 'received' || value === 'failed'
  );
}

/** `__TEST_BRIDGE_RECEIVE_STATE__`'s answer, checked field by field, so a renamed hook field fails here by name. */
export function parseBridgeReceiveState(value: unknown): BridgeReceiveStateSnapshot {
  if (value === null || typeof value !== 'object') {
    throw new Error(`__TEST_BRIDGE_RECEIVE_STATE__ returned ${JSON.stringify(value)}, not a state object`);
  }
  const field = (key: string): unknown => Reflect.get(value, key);
  const text = (key: string): string | undefined => {
    const item = field(key);
    return typeof item === 'string' ? item : undefined;
  };
  const count = (key: string): number | undefined => {
    const item = field(key);
    return typeof item === 'number' ? item : undefined;
  };
  const flag = (key: string): boolean | undefined => {
    const item = field(key);
    return typeof item === 'boolean' ? item : undefined;
  };
  const found = field('found');
  if (typeof found !== 'boolean') throw new Error('__TEST_BRIDGE_RECEIVE_STATE__ has no boolean found');
  const phase = field('phase');
  if (phase !== undefined && !isBridgeReceivePhase(phase)) {
    throw new Error(`__TEST_BRIDGE_RECEIVE_STATE__ returned an unknown phase ${JSON.stringify(phase)}`);
  }
  return {
    found,
    phase,
    displayMessage: text('displayMessage'),
    status: count('status'),
    amount: text('amount'),
    faucetId: text('faucetId'),
    evmTxHash: text('evmTxHash'),
    error: text('error'),
    midenNoteId: text('midenNoteId'),
    sourceChainId: count('sourceChainId'),
    usdcxRemoteRecipient: text('usdcxRemoteRecipient'),
    usdcxExecuteTxHash: text('usdcxExecuteTxHash'),
    readyAt: count('readyAt'),
    cctpForwarded: flag('cctpForwarded'),
    cctpForwardFee: text('cctpForwardFee')
  };
}

/** One bridged-receive row through the service worker's `__TEST_BRIDGE_RECEIVE_STATE__`. */
export async function bridgeReceiveState(wallet: Wallet, txId: string): Promise<BridgeReceiveStateSnapshot> {
  const state: unknown = await swOf(wallet).evaluate(async id => {
    const hook: unknown = Reflect.get(globalThis, '__TEST_BRIDGE_RECEIVE_STATE__');
    if (typeof hook !== 'function') {
      throw new Error('__TEST_BRIDGE_RECEIVE_STATE__ is missing: the wallet was not built with MIDEN_E2E_TEST=true');
    }
    return hook(id);
  }, txId);
  return parseBridgeReceiveState(state);
}

/**
 * The symbol the UI shows for the native token: the current account's balance row, whose metadata the store resolves
 * the way the send flow does (`getNativeDisplayMetadataSync`). Throws when the row or its symbol is missing.
 */
export async function readNativeDisplaySymbol(page: Page, nativeTokenId: string): Promise<string> {
  const read = await page.evaluate(tokenId => {
    const store:
      | {
          getState?: () => {
            currentAccount?: { publicKey?: string } | null;
            balances?: Record<string, Array<{ tokenId?: string; metadata?: { symbol?: string } }>>;
          };
        }
      | undefined = Reflect.get(globalThis, '__TEST_STORE__');
    const state = store?.getState?.();
    const account = state?.currentAccount?.publicKey;
    const rows = account === undefined ? [] : (state?.balances?.[account] ?? []);
    return {
      account: account ?? null,
      symbol: rows.find(row => row.tokenId === tokenId)?.metadata?.symbol ?? null,
      tokenIds: rows.map(row => String(row.tokenId ?? ''))
    };
  }, nativeTokenId);
  if (!read.symbol) {
    throw new Error(
      `readNativeDisplaySymbol: no symbol for ${nativeTokenId} on account ${read.account ?? '(none)'}; ` +
        `balance rows: ${read.tokenIds.join(', ') || '(none)'}`
    );
  }
  return read.symbol;
}

/** The network sheet rows a USDCx burn offers on testnet, in no particular order (bridge-networks.ts). */
export const USDCX_DESTINATION_CHIPS: readonly string[] = [
  'send-network-arc-testnet',
  'send-network-sepolia',
  'send-network-base-sepolia',
  'send-network-arbitrum-sepolia'
];
const ARC_CHIP = 'send-network-arc-testnet';
// The burn's destination snapshot read alone may take its whole 15 s budget before the row is queued.
const SUBMIT_TIMEOUT_MS = 60_000;
const REVIEW_READY_TIMEOUT_MS = 60_000;
const RPC_FAILURE = /\b(HTTP|RPC|JSON-RPC|429|5\d\d|fetch|timed? ?out|timeout|rate.?limit\w*)\b/i;

export interface NetworkChipState {
  testId: string;
  /** The network row's `aria-pressed`, or null when it has none. */
  pressed: string | null;
}

const NON_EVM_DESTINATION_CHIPS = ['miden', 'solana', 'bitcoin', 'near'].map(id => `send-network-${id}`);

export function usdcxChipIdsProblem(chips: readonly NetworkChipState[]): string | undefined {
  const ids = new Set<string>();
  for (const { testId } of chips) {
    if (NON_EVM_DESTINATION_CHIPS.includes(testId)) return `unexpected network row ${testId}`;
    if (ids.has(testId)) return `duplicate network row ${testId}`;
    ids.add(testId);
  }
  const missing = USDCX_DESTINATION_CHIPS.find(id => !ids.has(id));
  return missing === undefined ? undefined : `missing network row ${missing}`;
}

export function usdcxChipsProblem(chips: readonly NetworkChipState[], selected?: string): string | undefined {
  const idsProblem = usdcxChipIdsProblem(chips);
  if (idsProblem) return idsProblem;
  if (selected !== undefined && !chips.some(chip => chip.testId === selected)) return `missing network row ${selected}`;
  const wrong = chips.filter(chip => chip.pressed !== (chip.testId === selected ? 'true' : 'false'));
  const expected = selected === undefined ? 'no row may be pressed' : `only ${selected} may be pressed`;
  return wrong.length === 0
    ? undefined
    : `aria-pressed ${wrong.map(chip => `${chip.testId}=${chip.pressed}`).join(', ')}; ${expected}`;
}

/** A query parameter of a hash route such as `fullpage.html#/send/review?network=arc-testnet`. */
export function reviewQueryParam(url: string, name: string): string | null {
  const { hash } = new URL(url);
  const query = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '';
  return new URLSearchParams(query).get(name);
}

/**
 * A review-error that names an RPC failure, with no burn row queued: the wallet's snapshot read on the destination
 * chain failed (Q14).
 */
export function isArcSnapshotFailure(reviewError: string, newUsdcxRows: number): boolean {
  return newUsdcxRows === 0 && RPC_FAILURE.test(reviewError);
}

/**
 * Why a submit that never reached the generating screen failed. An RPC-shaped review-error with no burn row queued is
 * the wallet's destination snapshot read (burn.ts:103) failing on that chain's RPC: infra, never retried, the RPC
 * named by host.
 */
export function burnSubmitFailure(payoutChain: PayoutChain, reviewError: string, newUsdcxRows: number): string {
  const shown = redactProjectId(reviewError);
  if (!isArcSnapshotFailure(reviewError, newUsdcxRows)) {
    return `the review refused the burn: review-error "${shown}", ${newUsdcxRows} new usdcx rows`;
  }
  // Arc's message predates the L2 destinations and stays as it was.
  const rpc =
    payoutChain.chainId === ARC_PAYOUT.chainId
      ? 'Arc RPC'
      : `${payoutChain.networkName} RPC ${payoutChain.walletRpcName}`;
  return `${rpc} unavailable for the wallet's balance snapshot (burn.ts:103), infra: review-error "${shown}"`;
}

/** The value cell of the review's detail row labelled `label` (`DetailRow`: a label span beside a value div). */
export function detailRowValue(page: Page, label: string) {
  if (label.includes('"')) throw new Error(`detailRowValue: label ${label} cannot be quoted in XPath`);
  return page.locator(`xpath=//div[span[normalize-space(.)="${label}"]]/div`);
}

/**
 * The value text of a payout row. `DetailRow` renders a label span beside a column div whose first div is the value and
 * whose optional second line is the USD equivalent, so the token amount is read apart from that estimate.
 */
function payoutRowValue(scope: Page | Locator, testId: string): Locator {
  return scope.getByTestId(testId).locator(':scope > div > div:first-child');
}

function readNetworkChips(dialog: Locator): Promise<NetworkChipState[]> {
  return dialog.locator('[data-testid^="send-network-"]').evaluateAll(elements =>
    elements
      .map(element => ({
        testId: element.getAttribute('data-testid') ?? '',
        pressed: element.getAttribute('aria-pressed')
      }))
      .filter(({ testId }) => testId !== 'send-network-picker' && testId !== 'send-network-options')
  );
}

/** Checks the Circle destinations before the explicit choice and dismisses the picker. */
export async function expectArcPreselected(page: Page, timeoutMs: number): Promise<void> {
  await page.getByTestId('send-network-picker').click({ timeout: timeoutMs });
  const dialog = page.getByRole('dialog', { name: enText('selectNetwork'), exact: true });
  await expect
    .poll(async () => usdcxChipsProblem(await readNetworkChips(dialog)) ?? 'ok', {
      timeout: timeoutMs,
      message: 'checks the required Circle destinations and that no row is pressed before choosing a network'
    })
    .toBe('ok');
  await page.keyboard.press('Escape');
  await page.getByTestId(ARC_CHIP).waitFor({ state: 'hidden', timeout: timeoutMs });
}

/** What a USDCx burn's payout row reads (`UsdcxPayoutRows`). */
export interface UsdcxPayoutRowsText {
  /** `usdcx-payout-fee`: Circle's fee, which varies and is bounded by nothing the wallet shows. */
  fee: string;
}

/**
 * The payout row a burn of `amount` USDCx to `chainId` shows. Throws when the destination's fee allowance takes the
 * whole amount: the wallet still refuses that burn.
 */
export function usdcxPayoutRowsText(chainId: number, amount: string): UsdcxPayoutRowsText {
  const destination = USDCX_DESTINATIONS.get(chainId);
  if (destination === undefined) throw new Error(`usdcxPayoutRowsText: chain ${chainId} is not a USDCx destination`);
  const allowance = formatUnits(destination.payoutFeeAllowance, USDCX_DECIMALS);
  const amountUnits = parseUnits(amount, USDCX_DECIMALS);
  if (chainId === ETHEREUM_SEPOLIA_PAYOUT.chainId && amountUnits < SEPOLIA_MIN_BURN_UNITS) {
    throw new Error(
      `${amount} USDCx is below the ${formatUnits(SEPOLIA_MIN_BURN_UNITS, USDCX_DECIMALS)} USDCx minimum on ` +
        `${destination.chain.name}, so the wallet refuses the burn`
    );
  }
  if (minimumUsdcxPayout(chainId, amountUnits) <= 0n) {
    throw new Error(
      `${amount} USDCx does not exceed the ${allowance} USDC payout fee allowance on ${destination.chain.name}, ` +
        'so the wallet refuses the burn'
    );
  }
  return { fee: enText('usdcxPayoutFeeVaries') };
}

/**
 * Waits for the review's submit to enable. A review that refuses the burn keeps it disabled and says why in
 * `review-error`, so that text is thrown once it shows instead of the wait running out.
 */
export async function waitForReviewSubmitEnabled(page: Page, timeoutMs: number): Promise<void> {
  const submit = page.getByTestId('send-review-submit');
  const error = page.getByTestId('review-error');
  let refusal: string | undefined;
  await expect
    .poll(
      async () => {
        if (await submit.isEnabled()) return 'enabled';
        if (!(await error.isVisible())) return 'waiting';
        refusal = (await error.textContent()) ?? '';
        return 'review-error';
      },
      { timeout: timeoutMs, intervals: [500], message: 'send-review-submit enables, or review-error names the refusal' }
    )
    .not.toBe('waiting');
  if (refusal !== undefined) throw new Error(`the review refused the burn before submit: review-error "${refusal}"`);
}

/** The ready Sepolia review quotes a fee and a positive net amount, both in six-decimal USDC. */
export function matchesSepoliaReviewPayout(gross: string, fee: string | null, net: string | null): boolean {
  const units = (cell: string | null) => {
    const value = cell?.trim().match(/^((?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:\.\d{1,6})?) USDC$/)?.[1];
    return value === undefined ? undefined : parseUnits(value.replace(/,/g, ''), USDCX_DECIMALS);
  };
  const feeUnits = units(fee);
  const netUnits = units(net);
  return (
    feeUnits !== undefined &&
    netUnits !== undefined &&
    netUnits > 0n &&
    feeUnits + netUnits === parseUnits(gross, USDCX_DECIMALS)
  );
}

export interface BridgeOutUsdcxOptions {
  destAddress: `0x${string}`;
  /** Human amount, as typed, e.g. '1'. */
  amount: string;
  /** The composite native id (`<bech32>_<suffix>`) the wallet discovered (balance-truth.ts). */
  nativeTokenId: string;
  /** From `readNativeDisplaySymbol`. */
  nativeSymbol: string;
  /** Per-step timeout (default 30s). */
  stepTimeoutMs?: number;
  /** Where usdcx-route.png, usdcx-review-light.png and usdcx-review-dark.png go. */
  screenshotDir: string;
  /** Where Circle pays the burn (default Arc Testnet): the network picked, the review's network and the payout row. */
  payoutChain?: PayoutChain;
}

export interface BridgeOutUsdcxResult {
  reviewUrl: string;
  generatingUrl: string;
}

/** Reads the visible review payout row state without blocking the outer poll loop. */
export async function reviewPayoutProblem(
  page: Page,
  isSepolia: boolean,
  amount: string,
  expectedFee: string
): Promise<string> {
  const readVisibleText = async (
    testId: string
  ): Promise<{ kind: 'missing' } | { kind: 'multiple' } | { kind: 'ok'; text: string }> => {
    const row = payoutRowValue(page, testId).filter({ visible: true });
    const count = await row.count();
    if (count === 0) return { kind: 'missing' };
    if (count > 1) return { kind: 'multiple' };
    try {
      const text = await row.first().textContent({ timeout: 250 });
      return text === null ? { kind: 'missing' } : { kind: 'ok', text };
    } catch {
      return { kind: 'missing' };
    }
  };
  const fee = await readVisibleText('usdcx-payout-fee');
  if (fee.kind !== 'ok') return `fee=${fee.kind}`;
  if (!isSepolia) {
    return fee.text.replace(/\s+/g, ' ').trim() === expectedFee ? 'ok' : `fee=${JSON.stringify(fee.text)}`;
  }
  const net = await readVisibleText('usdcx-payout-net');
  if (net.kind !== 'ok') return `fee=${JSON.stringify(fee.text)}, net=${net.kind}`;
  return matchesSepoliaReviewPayout(amount, fee.text, net.text)
    ? 'ok'
    : `fee=${JSON.stringify(fee.text)}, net=${JSON.stringify(net.text)}`;
}

/**
 * Burn the native USDCx to an address on `opts.payoutChain` (default Arc Testnet) through the real Send UI (spec
 * section 5 step 6), ending on the generating-transaction screen. Checks on the way: the required USDCx
 * destinations in the network picker with no initial selection, the closed field naming the destination picked, the
 * route subtitle and fee row naming the native symbol, the payout fee row and the burn notice on route and review, and
 * the review's network.
 */
export async function bridgeOutUsdcx(wallet: Wallet, opts: BridgeOutUsdcxOptions): Promise<BridgeOutUsdcxResult> {
  const { page, extensionId } = wallet;
  const step = opts.stepTimeoutMs ?? STEP_TIMEOUT_MS;
  const payoutChain = opts.payoutChain ?? ARC_PAYOUT;
  if (opts.nativeSymbol.trim() === '' || opts.nativeSymbol.trim().toUpperCase() === 'MIDEN') {
    throw new Error(`bridgeOutUsdcx: "${opts.nativeSymbol}" cannot name USDCx, the asset a USDCx burn spends`);
  }
  const payout = usdcxPayoutRowsText(payoutChain.chainId, opts.amount);
  const routeFees = enText('usdcxMidenFees', { symbol: opts.nativeSymbol });
  const sponsorshipFee = enText('usdcxSponsorshipFee', { symbol: opts.nativeSymbol });
  const notice = enText('usdcxCircleWithdrawalNotice');
  const rowsBefore = new Set((await readBridgedSendRows(page)).filter(isOwnTransactionRow).map(row => row.id));
  fs.mkdirSync(opts.screenshotDir, { recursive: true });

  await page.goto(
    `chrome-extension://${extensionId}/fullpage.html#/send?tokenId=${encodeURIComponent(opts.nativeTokenId)}`
  );
  const flow = await commandSendForm(page, step);
  await flow.getByTestId('send-recipient-input').fill(opts.destAddress);
  await expectArcPreselected(page, step);
  await selectSendNetwork(page, { id: payoutChain.reviewNetwork, name: payoutChain.networkName }, step);
  await flow.getByTestId('send-amount-input').fill(opts.amount);

  const details = await openCommandSendDetails(page, step);
  const route = details.getByTestId('bridge-route-usdcx');
  await expect(route).toBeVisible({ timeout: step });
  // The route is forced for the native token; the click only guards against that changing.
  await route.click({ timeout: step });
  await expect(route.getByText(routeFees, { exact: true }), 'the route names the native fee asset').toBeVisible({
    timeout: step
  });
  await expect(payoutRowValue(details, 'usdcx-payout-fee'), "the route says Circle's fee varies").toHaveText(
    payout.fee,
    { timeout: step }
  );
  await expect(details.getByTestId('usdcx-burn-notice')).toHaveText(notice, { timeout: step });
  await page.screenshot({ path: path.join(opts.screenshotDir, 'usdcx-route.png') });
  await confirmCommandSendReview(page, step);
  const reviewUrl = page.url();
  expect(reviewQueryParam(reviewUrl, 'network'), `the review is for ${payoutChain.networkName}`).toBe(
    payoutChain.reviewNetwork
  );
  await expect(detailRowValue(page, enText('network'))).toHaveText(payoutChain.networkName, { timeout: step });
  const maximumFee = detailRowValue(page, enText('networkFeeMax'));
  await expect(maximumFee, 'the maximum fee row names the native fee asset').toContainText(sponsorshipFee);
  await expect(maximumFee.locator(':scope > div:first-child')).toContainText(opts.nativeSymbol);
  await expect(page.getByTestId('usdcx-burn-notice')).toHaveText(notice);
  await waitForReviewSubmitEnabled(page, REVIEW_READY_TIMEOUT_MS);
  const isSepolia = payoutChain.chainId === ETHEREUM_SEPOLIA_PAYOUT.chainId;
  await expect
    .poll(() => reviewPayoutProblem(page, isSepolia, opts.amount, payout.fee), {
      timeout: step,
      message: isSepolia
        ? 'the ready Sepolia fee and net sum to the gross withdrawal'
        : "the review says Circle's fee varies"
    })
    .toBe('ok');
  await page.screenshot({ path: path.join(opts.screenshotDir, 'usdcx-review-light.png') });
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.screenshot({ path: path.join(opts.screenshotDir, 'usdcx-review-dark.png') });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));

  await page.getByTestId('send-review-submit').click({ timeout: step });
  const generating = /\/generating-transaction(-full)?\//;
  let reviewError = '';
  await expect
    .poll(
      async () => {
        if (generating.test(page.url())) return 'generating';
        const error = page.getByTestId('review-error');
        if (!(await error.isVisible())) return 'waiting';
        reviewError = (await error.textContent()) ?? '';
        return 'review-error';
      },
      { timeout: SUBMIT_TIMEOUT_MS, intervals: [500] }
    )
    .not.toBe('waiting');
  if (!generating.test(page.url())) {
    const fresh = (await readBridgedSendRows(page)).filter(
      row => row.extraInputs?.provider === 'usdcx' && isOwnTransactionRow(row) && !rowsBefore.has(row.id)
    );
    throw new Error(burnSubmitFailure(payoutChain, reviewError, fresh.length));
  }
  return { reviewUrl, generatingUrl: page.url() };
}
