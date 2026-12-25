import { Address } from '@miden-sdk/miden-sdk';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';

import { sanitizedErrorCause } from '../../../../scripts/mainnet-log-tail.mjs';
import { publishVerifiedForwardUnspent } from '../../../../scripts/mainnet-swap-forward-unspent.mjs';
import { getEnvironmentConfig } from '../../config/environments';
import { expect, test, type GuardianAwareWalletPage } from '../../fixtures/two-wallets';
import {
  vaultBalanceByFaucetId,
  walletDiscoveredBaseFee,
  walletDiscoveredNativeFaucetId
} from '../../helpers/balance-truth';
import { hexFaucetToBech32 } from '../../helpers/faucet-address';
import {
  readTransactionRows,
  readTransactionRowsWithBytes,
  waitForTransactionRow,
  TxStatus,
  type TransactionRowSnapshot
} from '../../helpers/history';
import {
  armMainnetConsumeAuthorization,
  releaseMainnetConsumeAuthorization
} from '../../helpers/mainnet-consume-authorization';
import { mainnetConsumeRequestHash } from '../../helpers/mainnet-epoch-request';
import { remainingMainnetLoopBudget } from '../../helpers/mainnet-loop-budget';
import { restoreMainnetLoopGuardian } from '../../helpers/mainnet-loop-wallet';
import { readMainnetMidenOwnNoteCreator } from '../../helpers/mainnet-miden-indexer';
import { fetchMainnetOneClickUsdPrices } from '../../helpers/mainnet-one-click-prices';
import { armMainnetSendAuthorization, releaseMainnetSendAuthorization } from '../../helpers/mainnet-send-authorization';
import {
  loadMainnetSwapCheckpoint,
  saveMainnetSwapCheckpoint,
  mainnetSwapNextAction,
  mainnetSwapRequestExpiresAt,
  minimumFirstSwapRecoveryReturn,
  swapProceeds,
  type MainnetSwapCheckpoint,
  type SavedSwapHolding,
  type SwapOrderEvidence
} from '../../helpers/mainnet-swap-checkpoint';
import {
  assertRecoveryOfferMeetsWalletMinimum,
  authorizeMainnetSwapRecoveryReturn,
  authorizeMainnetSwapReturnReplacement,
  prepareMainnetSwapClaimRecovery,
  readMainnetSwapReturnAbsence,
  readMainnetSwapPayback,
  requireRecoveredCanaryClaimRow,
  type MainnetSwapBalances,
  type MainnetSwapPaybackEvidence,
  type MainnetSwapPaybackScope
} from '../../helpers/mainnet-swap-claim';
import { AUDITED_HELD_SWAP, closeSwapHeldDust } from '../../helpers/mainnet-swap-held';
import {
  chooseMainnetSwapLoop,
  planMainnetSwapLoop,
  swapSearchAmounts,
  swapValue,
  realizedSwapLoss,
  SWAP_LOSS_CAP,
  SWAP_MIN_BASE_UNITS,
  SWAP_TX_FEE_MULTIPLE,
  SwapRouteOutsideLimits,
  type SwapLoopPlan
} from '../../helpers/mainnet-swap-plan';
import {
  MainnetSwapFloorUnavailable,
  prepareMainnetSwapReview,
  readLiveSwapLeg,
  swapDisplayAmount,
  runPreparedSwap,
  cachedSolverRegistry,
  recordTerminalRouteRefusal,
  stopsPairAmountSearch,
  swapQuoteRefusal
} from '../../helpers/mainnet-swap-ui';
import { isCanaryMode, runCanary, type CanaryBrowser } from '../../helpers/mainnet-wallet-canary';
import { exportPublicInputNote } from '../../helpers/swap';
import { nightlyAmount, nightlyDuration, observeNightly, observedStage } from '../../reporting/nightly-observation';

const STATE_PATH = 'test-results/mainnet-swap-state/roundtrip.json';
const PRICE_IDS: Record<string, string> = {
  ETH: 'ethereum',
  BTC: 'bitcoin',
  USDC: 'usd-coin',
  USDCX: 'usd-coin',
  USDT: 'tether',
  SOL: 'solana',
  NEAR: 'near',
  PAXG: 'pax-gold'
};
test.use({ injectFeeFaucet: false });
test.describe.configure({ mode: 'serial', retries: 0 });
let claimStage = 'before-claim';
let claimLeg: 'forward' | 'reverse' | undefined;
test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus || isCanaryMode(process.env.MAINNET_SWAP_MODE)) return;
  mkdirSync('test-results', { recursive: true });
  writeFileSync(
    'test-results/mainnet-swap-claim-failure.json',
    JSON.stringify(
      {
        version: 1,
        runId: process.env.GITHUB_RUN_ID,
        mode: process.env.MAINNET_SWAP_MODE,
        claimStage,
        claimLeg,
        cause: info.error ? sanitizedErrorCause(info.error) : undefined
      },
      null,
      2
    )
  );
});

const holding = (saved: SavedSwapHolding) => ({
  ...saved,
  balance: BigInt(saved.balance),
  usdMicros: BigInt(saved.usdMicros)
});

function persist(state: MainnetSwapCheckpoint): void {
  state.updatedAt = new Date().toISOString();
  saveMainnetSwapCheckpoint(STATE_PATH, state);
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/mainnet-swap-summary.json', `${JSON.stringify(state, null, 2)}\n`);
  writeFileSync(
    'test-results/mainnet-swap-summary.md',
    [
      '### Mainnet solver swap loop',
      `- State: ${state.phase}`,
      `- Route: ${state.offer.symbol} -> ${state.request.symbol} -> ${state.offer.symbol}`,
      `- Principal: ${state.principal} base units; forward: ${state.forwardOrderId ?? 'not identified'}; reverse: ${state.reverseOrderId ?? 'not identified'}`,
      `- Native fees paid/budget: ${state.paidFees}/${state.feeBudget} base units`,
      `- Realized loss: ${state.realizedCostUsdMicros === undefined ? 'pending' : `$${swapDisplayAmount(BigInt(state.realizedCostUsdMicros), 6)}`}`,
      `- USD price snapshot: ${state.pricedAt}`,
      '- Amount search: $1.00, $1.01, $1.02, $1.05, $1.10, $1.25, $1.50, $2.00, rounded up to token precision.',
      `- Loss ceiling: $${swapDisplayAmount(BigInt(state.lossBudgetUsdMicros ?? SWAP_LOSS_CAP), 6)}, not a spend target. A pending or recovered cancellation is not passing swap coverage.`,
      ''
    ].join('\n')
  );
}

async function balances(
  wallet: GuardianAwareWalletPage,
  state: Pick<MainnetSwapCheckpoint, 'offer' | 'request' | 'native'>
) {
  await wallet.refreshBalancesLanded(90_000);
  return {
    offer: await vaultBalanceByFaucetId(wallet.page, state.offer.faucetId),
    request: await vaultBalanceByFaucetId(wallet.page, state.request.faucetId),
    native: await vaultBalanceByFaucetId(wallet.page, state.native.faucetId)
  };
}

async function registry(wallet: GuardianAwareWalletPage) {
  let accepted: ReturnType<typeof cachedSolverRegistry> | undefined;
  await expect
    .poll(
      async () => {
        const stored = await wallet.page.evaluate(
          () =>
            new Promise<{ config: unknown; derived: unknown; tokenLists: unknown[] }>(resolve => {
              chrome.storage.local.get(
                [
                  'bridge_config_v1:mainnet',
                  'bridge_config_derived_v2:mainnet',
                  'token_list_cache_v2:mainnet',
                  'token_list_cache_v1:mainnet'
                ],
                items => {
                  resolve({
                    config: items['bridge_config_v1:mainnet'],
                    derived: items['bridge_config_derived_v2:mainnet'],
                    tokenLists: [items['token_list_cache_v2:mainnet'], items['token_list_cache_v1:mainnet']]
                  });
                }
              );
            })
        );
        try {
          const registry = cachedSolverRegistry(stored.config, stored.derived, stored.tokenLists);
          if (!registry.tokenListLoaded) return false;
          accepted = registry;
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 90_000, intervals: [1_000], message: 'The mainnet solver registry and token list did not hydrate' }
    )
    .toBe(true);
  if (!accepted) throw new Error('No accepted mainnet solver registry');
  const { pairs, service, priceAssets } = accepted;
  const assets = [
    ...pairs.tokens.flatMap(token => (token.binanceAsset ? [token.binanceAsset] : [])),
    ...priceAssets.values()
  ];
  const ids = [...new Set(assets.flatMap(asset => (PRICE_IDS[asset] ? [PRICE_IDS[asset]!] : [])))];
  const prices = await fetchMainnetOneClickUsdPrices(ids);
  const tokens: SavedSwapHolding[] = [];
  for (const token of pairs.tokens) {
    const faucetId = await hexFaucetToBech32(wallet, token.faucetId);
    const asset = priceAssets.get(faucetId.split('_')[0]!) ?? token.binanceAsset;
    const priceId = asset ? PRICE_IDS[asset] : undefined;
    const usdMicros = priceId ? prices.usdMicrosById[priceId] : undefined;
    if (!usdMicros) {
      console.log(`Swap token ${token.ticker} skipped: no USD price`);
      continue;
    }
    tokens.push({
      faucetId,
      hex: token.faucetId,
      symbol: token.ticker,
      decimals: token.decimals,
      balance: (await vaultBalanceByFaucetId(wallet.page, faucetId)).toString(),
      usdMicros: usdMicros.toString()
    });
  }
  const nativeId = await walletDiscoveredNativeFaucetId(wallet.page);
  const native = tokens.find(token => token.faucetId === nativeId);
  if (!native) throw new Error('The native fee asset has no priced solver registry entry');
  const fee = await walletDiscoveredBaseFee(wallet.page);
  if (fee === null || !Number.isSafeInteger(fee) || fee <= 0)
    throw new Error('The wallet did not discover a positive native base fee');
  return { service, tokens, native, baseFee: BigInt(fee), pairs: pairs.pairs, prices };
}

async function prepare(
  wallet: GuardianAwareWalletPage,
  runId: string,
  live: Awaited<ReturnType<typeof registry>>
): Promise<MainnetSwapCheckpoint | undefined> {
  const allowance = remainingMainnetLoopBudget(runId, 'swap', []);
  const feesUsd = swapValue(holding(live.native), 6n * SWAP_TX_FEE_MULTIPLE * live.baseFee);
  const candidates: Array<{ plan: SwapLoopPlan; offer: SavedSwapHolding; request: SavedSwapHolding }> = [];
  const refusals: NonNullable<ReturnType<typeof swapQuoteRefusal>>[] = [];
  let attempts = 0;
  let excludedByRouteLimits = 0;
  for (const pair of live.pairs) {
    for (const direction of [pair.faucetIds, [...pair.faucetIds].reverse()]) {
      const offer = live.tokens.find(token => token.hex === direction[0]);
      const request = live.tokens.find(token => token.hex === direction[1]);
      if (!offer || !request || BigInt(offer.balance) === 0n) continue;
      const amounts = swapSearchAmounts(holding(offer));
      if (!amounts.length) console.log(`Swap ${offer.symbol}/${request.symbol} skipped: no search amount fits`);
      for (const amount of amounts) {
        attempts++;
        // Even an unexpected zero-value fill must fit the remaining allowance.
        if (swapValue(holding(offer), amount) + feesUsd > allowance) {
          excludedByRouteLimits++;
          continue;
        }
        try {
          const forward = await readLiveSwapLeg(live.service, offer, request, amount);
          const intermediateFees =
            request.faucetId === live.native.faucetId ? 2n * SWAP_TX_FEE_MULTIPLE * live.baseFee : 0n;
          const reverseAmount = forward.minimumReceive - intermediateFees;
          if (reverseAmount < SWAP_MIN_BASE_UNITS || swapValue(holding(request), reverseAmount, false) < 1_000_000n) {
            excludedByRouteLimits++;
            continue;
          }
          const reverse = await readLiveSwapLeg(live.service, request, offer, reverseAmount);
          const plan = planMainnetSwapLoop({
            forward,
            reverse,
            native: holding(live.native),
            baseFee: live.baseFee,
            recoveryTxs: 2n
          });
          if (plan.worstCaseLossUsdMicros > allowance) {
            excludedByRouteLimits++;
            continue;
          }
          candidates.push({ plan, offer, request });
          break;
        } catch (error) {
          if (error instanceof SwapRouteOutsideLimits) excludedByRouteLimits++;
          const refusal = swapQuoteRefusal(error);
          if (refusal) refusals.push(refusal);
          console.log(
            `Swap candidate ${offer.symbol}/${request.symbol} ${amount} refused: ${error instanceof Error ? error.message : String(error)}`
          );
          if (stopsPairAmountSearch(refusal)) break;
        }
      }
    }
  }
  const chosen = chooseMainnetSwapLoop(candidates.map(candidate => candidate.plan));
  const candidate = candidates.find(entry => entry.plan === chosen);
  if (!chosen || !candidate) {
    if (recordTerminalRouteRefusal(observeSwap('forward'), attempts, refusals, excludedByRouteLimits)) return;
    throw new Error('Could not qualify all mainnet swap candidates or find a safe funded route');
  }
  if (Date.now() - Date.parse(live.prices.pricesUpdatedAt) > 5 * 60_000)
    throw new Error('USD valuations expired during route selection');
  const oldRows = await readTransactionRows(wallet.page);
  const timestamp = new Date().toISOString();
  return {
    version: 1,
    network: 'mainnet',
    account: await wallet.getAccountAddress(),
    sourceRunId: runId,
    authorizationRunId: runId,
    phase: 'forward-authorized',
    createdAt: timestamp,
    pricedAt: live.prices.pricesUpdatedAt,
    updatedAt: timestamp,
    offer: candidate.offer,
    request: candidate.request,
    native: live.native,
    baseFee: live.baseFee.toString(),
    principal: chosen.forward.offer.toString(),
    forwardMinimum: chosen.forward.minimumReceive.toString(),
    reverseMinimum: chosen.reverse.minimumReceive.toString(),
    knownOrderIds: oldRows.flatMap(row =>
      row.type === 'swap' && row.extraInputs?.orderId !== undefined ? [String(row.extraInputs.orderId)] : []
    ),
    feeBudget: (6n * SWAP_TX_FEE_MULTIPLE * live.baseFee).toString(),
    paidFees: '0',
    lossBudgetUsdMicros: allowance.toString()
  };
}

async function evidence(
  wallet: GuardianAwareWalletPage
): Promise<{ rows: TransactionRowSnapshot[]; orders: SwapOrderEvidence[] }> {
  const rows = await readTransactionRows(wallet.page);
  const orders: SwapOrderEvidence[] = [];
  for (const row of rows) {
    if (
      row.type !== 'swap' ||
      row.status !== 2 ||
      row.extraInputs?.orderId === undefined ||
      !row.accountId ||
      !row.faucetId ||
      !row.amount ||
      typeof row.extraInputs.requestedFaucetId !== 'string' ||
      row.extraInputs.requestedAmount === undefined ||
      row.completedAt === undefined
    )
      continue;
    const canonical = (id: string) => (id.startsWith('0x') ? hexFaucetToBech32(wallet, id) : Promise.resolve(id));
    orders.push({
      id: row.id,
      orderId: String(row.extraInputs.orderId),
      account: await canonical(row.accountId),
      offeredFaucet: await canonical(row.faucetId),
      requestedFaucet: await canonical(row.extraInputs.requestedFaucetId),
      offer: row.amount,
      minimumReceive: String(row.extraInputs.requestedAmount),
      initiatedAt: row.completedAt
    });
  }
  return { rows, orders };
}

/** Read-only: closes the audited unfillable first return as held, never quoting, signing or submitting. */
async function closeHeldDust(wallet: GuardianAwareWalletPage, state: MainnetSwapCheckpoint, runId: string) {
  const authority = state.forwardRequestAuthority;
  if (
    state.phase !== 'reverse-authorized' ||
    state.sourceRunId !== AUDITED_HELD_SWAP.sourceRunId ||
    state.recoveryReturnAuthorizedAt === undefined ||
    !authority
  )
    return false;
  const payback = await readMainnetSwapPayback(getEnvironmentConfig().rpcUrl, {
    kind: 'swap',
    accountId: Address.fromBech32(state.account).accountId().toString(),
    faucetId: state.offer.hex,
    amount: state.principal,
    requestedFaucetId: state.request.hex,
    requestedAmount: authority.minimumReceive,
    noteId: authority.noteId,
    orderId: authority.orderId
  });
  const { rows, orders } = await evidence(wallet);
  const closed = closeSwapHeldDust(state, {
    runId,
    now: Date.now(),
    balances: await balances(wallet, state),
    payback,
    orders,
    pendingWalletRows: rows.filter(
      row =>
        row.status === TxStatus.Queued ||
        row.status === TxStatus.GeneratingTransaction ||
        row.status === TxStatus.Unconfirmed
    ).length
  });
  if (!closed) return false;
  persist(state);
  observeSwap('reverse', state)(
    { recoveryEffect: 'read_only' },
    { key: 'cleanup', status: 'passed', origin: 'wallet_assertion' }
  );
  return true;
}

async function authorizeReturn(
  state: MainnetSwapCheckpoint,
  runId: string,
  live: Awaited<ReturnType<typeof registry>>,
  result: Awaited<ReturnType<typeof settle>>
): Promise<void> {
  state.forwardReceived = result.received.toString();
  state.forwardRefunded = result.refunded.toString();
  state.paidFees = result.fees.toString();
  state.phase = 'forward-settled';
  persist(state);
  swapProceeds(
    BigInt(state.request.balance),
    result.now.request,
    result.received,
    state.request.faucetId === state.native.faucetId ? result.fees : 0n
  );
  const amount = result.now.request - BigInt(state.request.balance);
  if (amount <= 0n) throw new Error('The forward swap left no newly received return principal');
  const reverse = await readLiveSwapLeg(
    live.service,
    state.request,
    state.offer,
    amount,
    observeSwap('forward', state)
  );
  const paidUsd = swapValue(holding(state.native), result.fees);
  const loss =
    swapValue(holding(state.offer), BigInt(state.principal) - result.refunded) -
    swapValue(holding(state.offer), reverse.minimumReceive, false);
  const remaining = BigInt(state.feeBudget) - result.fees;
  if (remaining < 2n * SWAP_TX_FEE_MULTIPLE * BigInt(state.baseFee))
    throw new Error('No fee budget remains for the return create and claim');
  if (
    paidUsd + (loss > 0n ? loss : 0n) + swapValue(holding(state.native), remaining) >
    BigInt(state.lossBudgetUsdMicros ?? SWAP_LOSS_CAP)
  )
    throw new Error('Return exceeds the remaining $2 loss budget');
  if (swapValue(holding(state.request), amount, false) < 1_000_000n)
    throw new Error('Actual return proceeds are below the wallet $1 minimum');
  state.returnAmount = amount.toString();
  state.reverseMinimum = reverse.minimumReceive.toString();
  state.returnBaseline = {
    offer: result.now.offer.toString(),
    request: result.now.request.toString(),
    native: result.now.native.toString()
  };
  state.authorizationRunId = runId;
  state.phase = 'reverse-authorized';
  persist(state);
}

function observeSwap(leg: 'forward' | 'reverse', state?: MainnetSwapCheckpoint) {
  const invocation = process.env.E2E_WALLET_REPORT_INVOCATION;
  const recovery =
    invocation === 'swap-recovered-return' || invocation === 'swap-recover' || invocation === 'swap-recovery-grant';
  return observeNightly(test.info(), {
    key: recovery ? 'swap-recovery' : leg === 'forward' ? 'swap-forward' : 'swap-reverse',
    kind: recovery ? 'recovery' : invocation === 'swap-prepare' ? 'setup' : 'swap',
    surface: 'wallet_ui_and_helper',
    sourceRunId: state?.sourceRunId,
    provider: 'solver',
    sourceNetwork: 'Miden',
    destinationNetwork: 'Miden'
  });
}

function completeReturn(state: MainnetSwapCheckpoint, result: Awaited<ReturnType<typeof settle>>): void {
  const totalFees = BigInt(state.paidFees) + result.fees;
  const loss = realizedSwapLoss([
    { before: holding(state.offer), after: result.now.offer },
    { before: holding(state.request), after: result.now.request },
    { before: holding(state.native), after: result.now.native }
  ]);
  if (result.refunded > 0n) throw new Error('Return was partially reclaimed; intermediate principal is unresolved');
  if (loss > BigInt(state.lossBudgetUsdMicros ?? SWAP_LOSS_CAP) || totalFees > BigInt(state.feeBudget))
    throw new Error('Realized round-trip loss or network fees exceeded the authorized budget');
  state.reverseReceived = result.received.toString();
  state.paidFees = totalFees.toString();
  state.realizedCostUsdMicros = loss.toString();
  state.phase = 'complete';
  persist(state);
  const observe = observeSwap('reverse', state);
  if (BigInt(state.forwardRefunded ?? '0') > 0n) {
    observe(
      { outcome: 'partially_filled_and_refunded' },
      {
        key: 'cleanup',
        origin: 'wallet_assertion',
        status: 'failed',
        errorCode: 'input_refunded'
      }
    );
    throw new Error('Partial forward fill was safely recovered, not a passing full-fill acceptance');
  }
  const fresh = process.env.E2E_WALLET_REPORT_INVOCATION === 'swap-reverse';
  observe(
    { outcome: fresh ? 'full_swap_asserted' : 'usable_receipt' },
    {
      key: 'cleanup',
      origin: 'wallet_assertion',
      status: 'passed'
    }
  );
}

async function exactClaimFee(
  wallet: GuardianAwareWalletPage,
  state: MainnetSwapCheckpoint,
  receipt: TransactionRowSnapshot
) {
  const feeFaucet = receipt.feeFaucetId?.startsWith('0x')
    ? await hexFaucetToBech32(wallet, receipt.feeFaucetId)
    : receipt.feeFaucetId;
  if (
    receipt.status !== TxStatus.Completed ||
    !receipt.transactionId ||
    !/^0x[0-9a-f]{64}$/.test(receipt.transactionId) ||
    !receipt.feeAmount ||
    !/^[1-9]\d*$/.test(receipt.feeAmount) ||
    feeFaucet !== state.native.faucetId ||
    BigInt(receipt.feeAmount) > SWAP_TX_FEE_MULTIPLE * BigInt(state.baseFee)
  ) {
    throw new Error('Missing exact recovered consume receipt or authorized native fee');
  }
  return BigInt(receipt.feeAmount);
}

function assertClaimBalances(
  state: MainnetSwapCheckpoint,
  leg: 'forward' | 'reverse',
  before: MainnetSwapBalances,
  after: MainnetSwapBalances,
  received: bigint,
  fee: bigint
) {
  const offerNative = state.offer.hex === state.native.hex;
  const requestNative = state.request.hex === state.native.hex;
  const targetNative = leg === 'forward' ? requestNative : offerNative;
  expect(after.offer).toBe(before.offer + (leg === 'reverse' ? received : 0n) - (offerNative ? fee : 0n));
  expect(after.request).toBe(before.request + (leg === 'forward' ? received : 0n) - (requestNative ? fee : 0n));
  expect(after.native).toBe(before.native + (targetNative ? received : 0n) - fee);
}

async function confirmedCanaryReclaim(
  wallet: GuardianAwareWalletPage,
  state: MainnetSwapCheckpoint,
  scope: MainnetSwapPaybackScope
) {
  const rows = (await readTransactionRowsWithBytes(wallet.page, 'consume')).filter(
    row =>
      row.noteIds?.length === 1 &&
      row.noteIds[0] === scope.noteId &&
      row.extraInputs?.swapSettleKind === 'reclaim' &&
      row.extraInputs?.swapSettlePartial !== true
  );
  const reclaim = rows[0];
  if (rows.length !== 1 || !reclaim || reclaim.status !== TxStatus.Completed) return undefined;
  const actor = reclaim.accountId?.startsWith('0x')
    ? reclaim.accountId
    : reclaim.accountId && Address.fromBech32(reclaim.accountId).accountId().toString();
  if (actor !== scope.accountId) throw new Error('Canary reclaim belongs to a different account');
  const reclaimFee = await exactClaimFee(wallet, state, reclaim);
  const now = await balances(wallet, state);
  const fees = BigInt(state.native.balance) - now.native;
  if (
    fees <= reclaimFee ||
    fees - reclaimFee > SWAP_TX_FEE_MULTIPLE * BigInt(state.baseFee) ||
    fees > BigInt(state.feeBudget)
  )
    throw new Error('Canary reclaim fees differ from the original reserve');
  const expected = (asset: SavedSwapHolding) => BigInt(asset.balance) - (asset.hex === state.native.hex ? fees : 0n);
  expect(now.offer).toBe(expected(state.offer));
  expect(now.request).toBe(expected(state.request));
  return { received: 0n, refunded: BigInt(state.principal), fees, now };
}

async function settle(
  wallet: GuardianAwareWalletPage,
  state: MainnetSwapCheckpoint,
  leg: 'forward' | 'reverse',
  canary?: CanaryBrowser
): Promise<{ received: bigint; refunded: bigint; fees: bigint; now: Awaited<ReturnType<typeof balances>> }> {
  claimLeg = leg;
  const observe = canary?.observe ?? observeSwap(leg, state);
  const phaseTimeout = (timeoutMs: number) => canary?.phaseTimeout(timeoutMs) ?? timeoutMs;
  claimStage = 'payback-proof';
  const authority = leg === 'forward' ? state.forwardRequestAuthority : state.reverseRequestAuthority;
  const gate = process.env.MAINNET_SWAP_SDK_GATE;
  if (!authority || !gate) throw new Error('Missing original swap or immutable recovery claim gate');
  const scope: MainnetSwapPaybackScope = {
    kind: 'swap',
    accountId: Address.fromBech32(state.account).accountId().toString(),
    faucetId: (leg === 'forward' ? state.offer : state.request).hex,
    amount: leg === 'forward' ? state.principal : (state.returnAmount ?? '0'),
    requestedFaucetId: (leg === 'forward' ? state.request : state.offer).hex,
    requestedAmount: authority.minimumReceive,
    noteId: authority.noteId,
    orderId: authority.orderId
  };
  let found: MainnetSwapPaybackEvidence | undefined;
  let reportedInclusion = false;
  let originalConsumed = false;
  let partialFill = false;
  let reclaimed: Awaited<ReturnType<typeof confirmedCanaryReclaim>>;
  const onOriginalIncluded =
    canary || process.env.E2E_WALLET_REPORT_INVOCATION
      ? () => {
          if (reportedInclusion) return;
          observe(
            { outcome: 'included' },
            { key: 'inclusion', origin: 'sdk_read', status: 'passed', endpoint: 'miden_mainnet_rpc' }
          );
          reportedInclusion = true;
        }
      : undefined;
  const paybackTimeout = phaseTimeout(300_000);
  await observedStage(
    canary ? () => {} : observe,
    {
      key: 'payback',
      origin: 'sdk_read',
      timeoutMs: paybackTimeout,
      errorCode: 'order_outcome_unconfirmed',
      endpoint: 'miden_mainnet_rpc'
    },
    () =>
      expect
        .poll(
          async () => {
            found = await readMainnetSwapPayback(
              getEnvironmentConfig().rpcUrl,
              scope,
              onOriginalIncluded,
              canary
                ? {
                    originalConsumed: () => {
                      originalConsumed = true;
                    },
                    partialFill: () => {
                      partialFill = true;
                      canary.markPartialFill();
                    }
                  }
                : undefined
            );
            if (canary && !found && originalConsumed && !partialFill && !state.forwardClaimAuthority) {
              reclaimed = await confirmedCanaryReclaim(wallet, state, scope);
            }
            return found !== undefined || reclaimed !== undefined;
          },
          { timeout: paybackTimeout, intervals: [5_000], message: 'Exact original full-fill payback not proved' }
        )
        .toBe(true)
        .catch((error: unknown) => {
          if (error instanceof Error && 'matcherResult' in error) canary?.markPaybackTimeout();
          throw error;
        })
  );
  if (reclaimed) return reclaimed;
  const payback = found;
  if (!payback) throw new Error('Original funded swap payout is unresolved; never resubmit');
  const receivedAsset = leg === 'forward' ? state.request : state.offer;
  observe(
    { outcome: 'fully_filled' },
    { key: 'order', origin: 'sdk_read', status: 'passed', endpoint: 'miden_mainnet_rpc' }
  );
  if (canary)
    observe(undefined, { key: 'payback', origin: 'sdk_read', status: 'passed', endpoint: 'miden_mainnet_rpc' });
  observe({ outcome: payback.claimedAtBlock === undefined ? 'payment_unclaimed' : 'claimed' });
  claimStage = 'portfolio-reserve';
  const before = await balances(wallet, state);
  const existing = (await readTransactionRows(wallet.page)).filter(
    row => row.type === 'consume' && row.noteIds?.includes(payback.noteId)
  );
  if (canary && state.forwardClaimAuthority) {
    if (leg !== 'forward') throw new Error('Canary recovery uses only its original forward claim');
    const receipt = requireRecoveredCanaryClaimRow(
      state.forwardClaimAuthority,
      payback,
      [state.account, scope.accountId],
      existing
    );
    const claimFee = await exactClaimFee(wallet, state, receipt);
    const creationDebits = BigInt(state.paidFees);
    if (creationDebits <= 0n || creationDebits + claimFee > BigInt(state.feeBudget))
      throw new Error('Canary claim exceeds the original fee reserve');
    const beforeClaim = {
      offer:
        BigInt(state.offer.balance) -
        BigInt(state.principal) -
        (state.offer.hex === state.native.hex ? creationDebits : 0n),
      request: BigInt(state.request.balance) - (state.request.hex === state.native.hex ? creationDebits : 0n),
      native:
        BigInt(state.native.balance) -
        creationDebits -
        (state.offer.hex === state.native.hex ? BigInt(state.principal) : 0n)
    };
    assertClaimBalances(state, 'forward', beforeClaim, before, payback.amount, claimFee);
    observe({ outcome: 'claimed' }, { key: 'claim', origin: 'wallet_assertion', status: 'passed' });
    return { received: payback.amount, refunded: 0n, fees: creationDebits + claimFee, now: before };
  }
  const creationDebits = prepareMainnetSwapClaimRecovery(state, payback, before, leg);
  if (
    existing.length ||
    (await readTransactionRows(wallet.page)).some(
      row =>
        row.status === TxStatus.Queued ||
        row.status === TxStatus.GeneratingTransaction ||
        row.status === TxStatus.Unconfirmed
    )
  )
    throw new Error('Existing claim or unrelated wallet activity prevents native claim');
  claimStage = 'creator-proof';
  const creator = await readMainnetMidenOwnNoteCreator(authority.noteId, scope.accountId);
  if (creator.blockNumber !== payback.originalCreatedAtBlock)
    throw new Error('Original swap creator block differs from its inclusion proof');
  claimStage = 'input-discovery';
  await wallet.triggerSync(true);
  const file = await exportPublicInputNote(wallet, payback.noteId);
  claimStage = 'pending-control';
  await wallet.navigateTo('/history?filter=pending&view=list');
  const accept = wallet.page
    .locator(`[data-pending-note-id="${payback.noteId}"]`)
    .getByRole('button', { name: /^Accept Transfer$/ });
  await expect(accept).toBeVisible({ timeout: phaseTimeout(60_000) });
  await expect(accept).toBeEnabled({ timeout: phaseTimeout(60_000) });
  claimStage = 'claim-arm';
  canary?.beforeSpend();
  const handle = await armMainnetConsumeAuthorization(wallet.page, {
    accountId: scope.accountId,
    noteId: payback.noteId,
    canonicalSha256: mainnetConsumeRequestHash(Buffer.from(file, 'hex'), true)
  });
  const controller = new AbortController();
  let queued: TransactionRowSnapshot | undefined;
  try {
    claimStage = 'claim-queue';
    await accept.click(canary ? { timeout: phaseTimeout(60_000) } : undefined);
    await expect
      .poll(
        async () => {
          const rows = (await readTransactionRowsWithBytes(wallet.page, 'consume')).filter(row =>
            row.noteIds?.includes(payback.noteId)
          );
          if (rows.length > 1) throw new Error('Ambiguous original payout claim rows');
          queued = rows[0];
          return queued?.id;
        },
        { timeout: phaseTimeout(60_000) }
      )
      .toBeTruthy();
    if (!queued || queued.noteIds?.length !== 1) throw new Error('Claim includes unrelated notes');
    if (canary && queued.accountId !== state.account && queued.accountId !== scope.accountId)
      throw new Error('Canary claim belongs to a different wallet account');
    const queuedId = queued.id;
    claimStage = 'signed-claim-gate';
    await releaseMainnetConsumeAuthorization(wallet.page, handle, {
      checkpointPath: canary?.checkpointPath ?? STATE_PATH,
      gatePath: `${gate}.claim`,
      signal: canary
        ? AbortSignal.any([controller.signal, AbortSignal.timeout(phaseTimeout(240_000))])
        : controller.signal,
      ...(canary ? { beforeBrowserRelease: () => canary.beforeClaimRelease(state) } : {}),
      persist: async captured => {
        if (captured.requestCanonicalSha256 === undefined || captured.expiresAt === undefined)
          throw new Error('Missing actual signed native claim authority');
        const claim = {
          ...captured,
          requestCanonicalSha256: captured.requestCanonicalSha256,
          expiresAt: captured.expiresAt,
          noteId: payback.noteId,
          amount: payback.amount.toString(),
          ...(canary ? { walletRowId: queuedId } : {})
        };
        if (leg === 'forward') state.forwardClaimAuthority = claim;
        else state.reverseClaimAuthority = claim;
        if (canary) {
          state.paidFees = creationDebits.toString();
          canary.save(state);
        } else persist(state);
      }
    });
    claimStage = 'consume-commit';
    const claimTiming = nightlyDuration();
    const receipt = await waitForTransactionRow(
      wallet.page,
      queuedId,
      row => row?.status === TxStatus.Completed || row?.status === TxStatus.Failed,
      { what: 'the exact recovered swap claim', timeoutMs: phaseTimeout(300_000) }
    );
    const claimFee = await exactClaimFee(wallet, state, receipt);
    observe({ outcome: 'claimed' }, { key: 'claim', origin: 'wallet_assertion', status: 'passed', ...claimTiming() });
    claimStage = 'vault-reconciliation';
    const receiptTiming = nightlyDuration();
    await wallet.refreshBalancesLanded(phaseTimeout(90_000));
    const now = await balances(wallet, state);
    const fees = creationDebits + claimFee;
    assertClaimBalances(state, leg, before, now, payback.amount, claimFee);
    observe(
      {
        outcome: 'usable_receipt',
        received: nightlyAmount(receivedAsset, payback.amount),
        fee: nightlyAmount(state.native, fees)
      },
      { key: 'usable_receipt', origin: 'wallet_assertion', status: 'passed', ...receiptTiming() }
    );
    claimStage = 'public-claim-proof';
    let claimed: MainnetSwapPaybackEvidence | undefined;
    await expect
      .poll(
        async () => {
          claimed = await readMainnetSwapPayback(getEnvironmentConfig().rpcUrl, scope);
          return claimed?.claimedAtBlock !== undefined;
        },
        { timeout: phaseTimeout(90_000) }
      )
      .toBe(true);
    if (!canary) {
      writeFileSync(
        `test-results/mainnet-swap-${leg}-claim.json`,
        JSON.stringify(
          {
            sourceRunId: state.sourceRunId,
            authorityRunId: state.authorizationRunId,
            claimRunId: process.env.GITHUB_RUN_ID,
            originalNoteId: authority.noteId,
            creationTransactionId: creator.transactionId,
            creationAtBlock: creator.blockNumber,
            paybackNoteId: payback.noteId,
            paybackAmount: payback.amount.toString(),
            paybackCreatedAtBlock: payback.createdAtBlock,
            claimTransactionId: receipt.transactionId,
            claimedAtBlock: claimed?.claimedAtBlock,
            leg,
            claimFee: receipt.feeAmount,
            legNativeDebitsBeforeClaim: creationDebits.toString(),
            aggregateNativeCosts: (BigInt(state.paidFees) + fees).toString(),
            nativeFinal: now.native.toString(),
            requestFinal: now.request.toString()
          },
          null,
          2
        )
      );
    }
    claimStage = 'complete';
    if (process.env.E2E_WALLET_REPORT_INVOCATION === 'swap-recover') {
      observe(
        { recoveryEffect: 'prior_authorized_claim' },
        {
          key: 'claim',
          origin: 'sdk_read',
          status: 'passed',
          endpoint: 'miden_mainnet_rpc'
        }
      );
    }
    if (process.env.E2E_WALLET_REPORT_INVOCATION === 'swap-recovered-return') {
      observe(
        { recoveryEffect: 'prior_authorized_return' },
        {
          key: 'claim',
          origin: 'sdk_read',
          status: 'passed',
          endpoint: 'miden_mainnet_rpc'
        }
      );
    }
    return { received: payback.amount, refunded: 0n, fees, now };
  } finally {
    controller.abort();
  }
}

async function submitAuthorizedSwap(
  walletB: GuardianAwareWalletPage,
  authorized: MainnetSwapCheckpoint,
  leg: 'forward' | 'reverse',
  canary?: CanaryBrowser
) {
  const observe = canary?.observe ?? observeSwap(leg, authorized);
  if (leg === 'forward' ? authorized.forwardOrderId !== undefined : authorized.reverseOrderId !== undefined)
    throw new Error('This swap already has an order; reconcile it instead of submitting again');
  const observed = await evidence(walletB);
  if (
    observed.orders.some(
      row =>
        row.account === authorized.account &&
        row.initiatedAt >= Math.floor(Date.parse(authorized.createdAt) / 1000) - 30 &&
        !authorized.knownOrderIds.includes(row.orderId) &&
        !(leg === 'reverse' && row.orderId === authorized.forwardOrderId)
    )
  )
    throw new Error('A new unaccounted order exists; refusing to sign');
  const authorizationExpiresAt = mainnetSwapRequestExpiresAt(authorized, leg);
  const reviewRetryDeadline =
    leg === 'forward' &&
    canary === undefined &&
    process.env.MAINNET_SWAP_MODE === 'forward' &&
    authorized.phase === 'forward-authorized' &&
    authorized.sourceRunId === process.env.GITHUB_RUN_ID &&
    authorized.authorizationRunId === authorized.sourceRunId &&
    authorized.recoveredRunId === undefined &&
    authorized.forwardRequestAuthority === undefined
      ? authorizationExpiresAt
      : undefined;
  return runPreparedSwap(
    async () => {
      const snapshot = await registry(walletB);
      const before = await balances(walletB, authorized);
      const baseline =
        leg === 'forward'
          ? { offer: authorized.offer.balance, request: authorized.request.balance, native: authorized.native.balance }
          : authorized.returnBaseline;
      if (
        !baseline ||
        before.offer.toString() !== baseline.offer ||
        before.request.toString() !== baseline.request ||
        before.native.toString() !== baseline.native
      )
        throw new Error('Balances changed since swap authorization');
      if (snapshot.baseFee > BigInt(authorized.baseFee))
        throw new Error('Native fee increased beyond the authorization');
      if (leg === 'forward' && Date.now() >= authorizationExpiresAt)
        throw new Error('Forward authorization USD prices expired');
      const offered = leg === 'forward' ? authorized.offer : authorized.request;
      const requested = leg === 'forward' ? authorized.request : authorized.offer;
      const amount = BigInt(leg === 'forward' ? authorized.principal : (authorized.returnAmount ?? '0'));
      const minimum = BigInt(
        leg === 'forward' ? authorized.forwardMinimum : (authorized.recoveryReturnMinimum ?? authorized.reverseMinimum)
      );
      const gate = process.env.MAINNET_SWAP_SDK_GATE;
      if (!gate) throw new Error('Missing exact SDK swap authorization upload gate');
      const reviewed = await observedStage(
        observe,
        { key: 'preparation', origin: 'wallet_ui', errorCode: 'preparation_failed' },
        () =>
          prepareMainnetSwapReview(
            walletB,
            snapshot.service,
            offered,
            requested,
            amount,
            minimum,
            observe,
            '7d',
            () => {
              observe(undefined, {
                key: 'execution',
                origin: 'wallet_ui',
                status: 'in_progress',
                startAt: new Date().toISOString()
              });
            }
          )
      );
      observe({
        outcome: 'prepared',
        offered: nightlyAmount(offered, amount),
        minimum: nightlyAmount(requested, BigInt(reviewed.minimumReceive))
      });
      canary?.beforeSpend();
      if (reviewRetryDeadline !== undefined && Date.now() >= reviewRetryDeadline)
        throw new Error('Forward authorization USD prices expired');
      const handle = await armMainnetSendAuthorization(
        walletB.page,
        {
          kind: 'swap',
          accountId: Address.fromBech32(authorized.account).accountId().toString(),
          faucetId: offered.hex,
          amount: amount.toString(),
          requestedFaucetId: requested.hex,
          requestedAmount: reviewed.minimumReceive,
          expiresAt: Math.min(authorizationExpiresAt, canary?.slotEnd ?? Infinity)
        },
        canary !== undefined
      );
      return async () => {
        canary?.beforeSpend();
        const controller = new AbortController();
        try {
          const authorization = [
            observedStage(observe, { key: 'approval', origin: 'wallet_ui', errorCode: 'execution_failed' }, () =>
              reviewed.submit()
            ).catch(error => {
              controller.abort();
              throw error;
            }),
            releaseMainnetSendAuthorization(walletB.page, handle, {
              checkpointPath: canary?.checkpointPath ?? STATE_PATH,
              gatePath: gate,
              signal: controller.signal,
              persist: async authority => {
                if (authority.orderId === undefined) throw new Error('Missing actual SDK PSWAP order identity');
                const request = {
                  ...authority,
                  orderId: authority.orderId,
                  minimumReceive: reviewed.minimumReceive,
                  expiresAt: handle.expiresAt
                };
                if (leg === 'forward') {
                  authorized.forwardRequestAuthority = request;
                  authorized.forwardOrderId = request.orderId;
                } else {
                  authorized.reverseRequestAuthority = request;
                  authorized.reverseOrderId = request.orderId;
                }
                if (canary) canary.beforeRelease(authorized);
                else persist(authorized);
              }
            }).then(() => {
              if (canary)
                canary.observe(
                  { outcome: 'authorization_released' },
                  { key: 'execution', origin: 'wallet_assertion', status: 'passed' }
                );
            })
          ];
          if (canary) {
            const results = await Promise.allSettled(authorization);
            for (const result of results) if (result.status === 'rejected') throw result.reason;
          } else {
            await Promise.all(authorization);
            observe(
              { outcome: 'authorization_released' },
              { key: 'execution', origin: 'wallet_assertion', status: 'passed' }
            );
          }
          for (const key of ['proof', 'submission'] as const) {
            observe(undefined, {
              key,
              origin: 'sdk_read',
              status: 'unknown',
              evidence: 'not_recorded',
              reason: 'not_instrumented'
            });
          }
          return snapshot;
        } finally {
          controller.abort();
        }
      };
    },
    () => {
      if (canary) canary.unspent();
      else {
        authorized.phase = leg === 'forward' ? 'unspent' : 'forward-settled';
        persist(authorized);
      }
    },
    reviewRetryDeadline
  );
}

const swapMode = process.env.MAINNET_SWAP_MODE;
const testTitle =
  swapMode === 'canary-recover'
    ? 'real Guardian mainnet wallet reconciles the original canary order'
    : swapMode === 'canary'
      ? 'real Guardian mainnet wallet creates one directional canary order'
      : 'real Guardian mainnet solver swaps out and back with recycled principal';

test(testTitle, async ({ walletB }) => {
  test.setTimeout(1_800_000);
  if (process.env.E2E_NETWORK !== 'mainnet') throw new Error('The funded swap loop requires mainnet');
  const runId = process.env.GITHUB_RUN_ID;
  const mode = process.env.MAINNET_SWAP_MODE;
  if (isCanaryMode(mode))
    return runCanary(walletB, mode, {
      registry,
      evidence,
      submit: submitAuthorizedSwap,
      settle
    });
  const key = process.env.E2E_MAINNET_GUARDIAN_KEY_PAIR;
  if (
    !runId ||
    !/^\d+$/.test(runId) ||
    !key ||
    !['recover', 'prepare', 'forward', 'reverse', 'authorize-recovery-return'].includes(mode ?? '')
  )
    throw new Error('Missing explicit mainnet swap mode, workflow identity or Guardian key');
  if (process.env.GITHUB_RUN_ATTEMPT !== '1')
    throw new Error('Do not rerun funded workflow jobs; use a new serialized run to reconcile prior state');
  const reportedLeg = mode === 'reverse' ? 'reverse' : 'forward';
  await observedStage(
    observeSwap(reportedLeg),
    { key: 'wallet_session', origin: 'wallet_ui', errorCode: 'setup_failed' },
    async () => {
      await restoreMainnetLoopGuardian(walletB, key);
      await walletB.refreshBalancesLanded(90_000);
    }
  );
  let state = loadMainnetSwapCheckpoint(STATE_PATH);
  const account = await walletB.getAccountAddress();
  if (state && state.account !== account) {
    if (mode === 'recover' || mode === 'authorize-recovery-return') {
      observeSwap(reportedLeg, state)(undefined, {
        key: 'recovery_gate',
        origin: 'wallet_assertion',
        status: 'failed',
        errorCode: 'recovery_checkpoint_account_mismatch'
      });
    }
    throw new Error('The checkpoint belongs to a different Guardian account');
  }
  if (mode === 'authorize-recovery-return') {
    const replacement = process.env.MAINNET_SWAP_RETURN_REPLACEMENT_APPROVED === 'true';
    const first = process.env.MAINNET_SWAP_RECOVERY_RETURN_APPROVED === 'true';
    if (first === replacement || !state?.forwardRequestAuthority) {
      if (!first && !replacement) {
        observeSwap('reverse', state)(undefined, {
          key: 'recovery_gate',
          origin: 'wallet_assertion',
          status: 'failed',
          errorCode: 'recovery_approval_missing'
        });
      }
      throw new Error('Missing distinct explicit recovery-return approval or original signed checkpoint');
    }
    const original = state;
    const authority = state.forwardRequestAuthority;
    const scope: MainnetSwapPaybackScope = {
      kind: 'swap',
      accountId: Address.fromBech32(state.account).accountId().toString(),
      faucetId: state.offer.hex,
      amount: state.principal,
      requestedFaucetId: state.request.hex,
      requestedAmount: authority.minimumReceive,
      noteId: authority.noteId,
      orderId: authority.orderId
    };
    const proof = await readMainnetSwapPayback(getEnvironmentConfig().rpcUrl, scope);
    if (!proof || proof.claimedAtBlock === undefined)
      throw new Error('Original return proceeds are not proved and claimed');
    const live = await registry(walletB);
    if (live.baseFee > BigInt(state.baseFee))
      throw new Error('Native fee increased beyond the original recovery budget');
    const before = await balances(walletB, state);
    const quoted = await readLiveSwapLeg(
      live.service,
      state.request,
      state.offer,
      proof.amount,
      observeSwap('reverse', state)
    );
    const floor =
      replacement &&
      state.reverseRequestAuthority &&
      BigInt(state.reverseRequestAuthority.minimumReceive) > BigInt(state.reverseMinimum)
        ? state.reverseRequestAuthority.minimumReceive
        : state.reverseMinimum;
    const liveRequest = live.tokens.find(token => token.faucetId === original.request.faucetId);
    if (!liveRequest) throw new Error('The recovery offer token has no live price');
    assertRecoveryOfferMeetsWalletMinimum(holding(liveRequest), proof.amount);
    const allowedMinimum = replacement ? BigInt(floor) : minimumFirstSwapRecoveryReturn(state);
    if (quoted.minimumReceive < allowedMinimum) throw new Error('Recovery return quote exceeds the allowed shortfall');
    if (replacement) {
      if ((await readTransactionRows(walletB.page)).some(row => row.status === 0 || row.status === 1))
        throw new Error('Unresolved wallet activity prevents replacement authority');
      const absence = await readMainnetSwapReturnAbsence(getEnvironmentConfig().rpcUrl, state);
      state = authorizeMainnetSwapReturnReplacement(state, proof, before, runId, new Date().toISOString(), absence);
    } else {
      state = authorizeMainnetSwapRecoveryReturn(
        state,
        proof,
        before,
        runId,
        new Date().toISOString(),
        quoted.minimumReceive
      );
    }
    persist(state);
    writeFileSync(
      'test-results/mainnet-swap-recovery-grant.json',
      JSON.stringify(
        {
          sourceRunId: original.sourceRunId,
          recoveryRunId: runId,
          originalNoteId: authority.noteId,
          originalRequestSha256: authority.sha256,
          originalCanonicalSha256: authority.canonicalSha256,
          originalExpiresAt: authority.expiresAt,
          originalPricedAt: original.pricedAt,
          recordedOrderId: authority.orderId,
          verifiedProtocolOrderId: proof.orderId,
          returnAmount: state.returnAmount,
          recoveryReturnMinimum: state.recoveryReturnMinimum,
          recoveryReturnAuthorizedAt: state.recoveryReturnAuthorizedAt,
          recoveryReturnReplacement: state.recoveryReturnReplacement,
          returnExpiresAt: mainnetSwapRequestExpiresAt(state, 'reverse'),
          aggregateNativeCosts: state.paidFees,
          originalFeeBudget: state.feeBudget,
          paybackNoteId: proof.noteId,
          paybackCreatedAtBlock: proof.createdAtBlock,
          paybackClaimedAtBlock: proof.claimedAtBlock
        },
        null,
        2
      )
    );
    return;
  }
  if (
    mode === 'recover' &&
    state?.recoveryReturnAuthorizedAt !== undefined &&
    state.recoveredRunId === runId &&
    state.authorizationRunId === runId
  ) {
    const replacement = process.env.MAINNET_SWAP_RETURN_REPLACEMENT_APPROVED === 'true';
    const first = process.env.MAINNET_SWAP_RECOVERY_RETURN_APPROVED === 'true';
    if (
      first === replacement ||
      Boolean(state.recoveryReturnReplacement) !== replacement ||
      state.phase !== 'reverse-authorized' ||
      state.reverseRequestAuthority ||
      state.reverseOrderId ||
      Date.now() >= mainnetSwapRequestExpiresAt(state, 'reverse')
    )
      throw new Error('Fresh recovery grant changed, expired or already used; never renew it');
    if (!process.env.GITHUB_OUTPUT) throw new Error('Missing workflow recovery output channel');
    appendFileSync(process.env.GITHUB_OUTPUT, 'recovery_only=true\n');
    return;
  }
  if (mode === 'prepare') {
    if (
      state?.recoveredRunId === runId ||
      (state?.phase === 'reverse-authorized' && state.authorizationRunId === runId)
    )
      return;
    if (mainnetSwapNextAction(state) !== 'prepare')
      throw new Error('Previous principal is unresolved; refusing a new forward swap');
    const prepareTiming = nightlyDuration();
    const authorized = await prepare(walletB, runId, await registry(walletB));
    if (!authorized) {
      if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `MAINNET_SWAP_NO_FIT_RUN_ID=${runId}\n`);
      test.skip(true, 'No solver round trip met the original quote and spending limits');
      return;
    }
    persist(authorized);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'authorized=true\n');
    observeSwap('forward', authorized)(
      {
        outcome: 'prepared',
        offered: nightlyAmount(authorized.offer, BigInt(authorized.principal)),
        minimum: nightlyAmount(authorized.request, BigInt(authorized.forwardMinimum))
      },
      { key: 'preparation', origin: 'wallet_assertion', status: 'passed', ...prepareTiming() }
    );
    return;
  }
  if (!state) {
    if (mode === 'recover' && process.env.MAINNET_SWAP_BOOTSTRAP === 'true') {
      observeSwap('forward')(
        { recoveryEffect: 'no_work' },
        {
          key: 'cleanup',
          status: 'passed',
          origin: 'wallet_assertion'
        }
      );
      return;
    }
    throw new Error('Missing durable swap authorization; do not bootstrap over a previous attempt');
  }
  if (mainnetSwapNextAction(state) === 'prepare') {
    if (mode === 'recover') {
      observeSwap('forward', state)(
        { recoveryEffect: 'no_work' },
        {
          key: 'cleanup',
          status: 'passed',
          origin: 'wallet_assertion'
        }
      );
    }
    return;
  }
  if (mainnetSwapNextAction(state) === 'stop')
    throw new Error('The checkpoint requires operator recovery before another spend');
  if (mode === 'recover') {
    if (await closeHeldDust(walletB, state, runId)) return;
    if (process.env.MAINNET_SWAP_PRIOR_FORWARD_UNSPENT === 'true') {
      if (
        !['45118679621', '48937151251', '49134684242', '49221248529'].includes(state.sourceRunId) ||
        state.authorizationRunId !== state.sourceRunId ||
        state.phase !== 'forward-authorized' ||
        state.paidFees !== '0' ||
        state.forwardRequestAuthority ||
        state.reverseRequestAuthority ||
        state.forwardOrderId ||
        state.reverseOrderId
      )
        throw new Error('Audited Swap checkpoint no longer matches');
      const live = await balances(walletB, state);
      if (
        live.offer !== BigInt(state.offer.balance) ||
        live.request !== BigInt(state.request.balance) ||
        live.native !== BigInt(state.native.balance)
      )
        throw new Error('Audited Swap custody changed');
      state.phase = 'unspent';
      persist(state);
      return;
    }
    if (state.phase === 'forward-authorized' && process.env.MAINNET_SWAP_PRIOR_FORWARD_ATTEMPTED === 'false') {
      state.phase = 'unspent';
      persist(state);
      observeSwap('forward', state)(
        { recoveryEffect: 'read_only' },
        {
          key: 'cleanup',
          status: 'passed',
          origin: 'wallet_assertion'
        }
      );
      return;
    }
    if (!process.env.GITHUB_OUTPUT) throw new Error('Missing workflow recovery output channel');
    appendFileSync(process.env.GITHUB_OUTPUT, 'recovery_only=true\n');
    state.recoveredRunId = runId;
    persist(state);
    if (state.phase === 'reverse-authorized' && process.env.MAINNET_SWAP_PRIOR_REVERSE_ATTEMPTED === 'false') {
      const current = await balances(walletB, state);
      const baseline = state.returnBaseline;
      if (
        !baseline ||
        current.offer.toString() !== baseline.offer ||
        current.request.toString() !== baseline.request ||
        current.native.toString() !== baseline.native
      )
        throw new Error('Balances changed before return recovery');
      await authorizeReturn(state, runId, await registry(walletB), {
        received: BigInt(state.forwardReceived ?? '0'),
        refunded: BigInt(state.forwardRefunded ?? '0'),
        fees: BigInt(state.paidFees),
        now: await balances(walletB, state)
      });
      return;
    }
    if (state.phase === 'forward-settled')
      throw new Error('Claimed proceeds require a separately approved first recovery-return grant');
    const leg = state.phase === 'reverse-authorized' ? 'reverse' : 'forward';
    const result = await settle(walletB, state, leg);
    if (leg === 'forward' && Date.now() >= mainnetSwapRequestExpiresAt(state, 'reverse')) {
      state.forwardReceived = result.received.toString();
      state.forwardRefunded = '0';
      state.paidFees = result.fees.toString();
      state.phase = 'forward-settled';
      persist(state);
      return;
    }
    if (leg === 'forward') await authorizeReturn(state, runId, await registry(walletB), result);
    else completeReturn(state, result);
    return;
  }
  if (mode === 'forward' && state.phase === 'reverse-authorized') return;
  const leg = mode === 'forward' ? 'forward' : 'reverse';
  if (state.phase !== `${leg}-authorized` || state.authorizationRunId !== runId)
    throw new Error('This run has no authorization to submit that swap leg');
  const live = await submitAuthorizedSwap(walletB, state, leg).catch(async (error: unknown) => {
    if (mode !== 'forward' || !(error instanceof MainnetSwapFloorUnavailable)) throw error;
    const gate = process.env.MAINNET_SWAP_SDK_GATE;
    if (!gate) throw new Error('Missing exact SDK swap authorization upload gate');
    await publishVerifiedForwardUnspent(STATE_PATH, gate, runId);
    test.skip(true, 'No solver quote held the original minimum');
    return undefined;
  });
  if (!live) return;
  const result = await settle(walletB, state, leg);
  if (leg === 'forward') await authorizeReturn(state, runId, live, result);
  else completeReturn(state, result);
});
