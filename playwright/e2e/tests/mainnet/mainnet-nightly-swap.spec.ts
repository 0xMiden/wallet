import { mkdirSync, writeFileSync } from 'node:fs';

import { sanitizedErrorCause } from '../../../../scripts/mainnet-log-tail.mjs';
import { expect, test, type GuardianAwareWalletPage } from '../../fixtures/two-wallets';
import {
  vaultBalanceByFaucetId,
  walletDiscoveredBaseFee,
  walletDiscoveredNativeFaucetId
} from '../../helpers/balance-truth';
import { hexFaucetToBech32 } from '../../helpers/faucet-address';
import { isOwnTransactionRow, readTransactionRows, TxStatus, waitForTransactionRow } from '../../helpers/history';
import { fetchMainnetOneClickUsdPrices } from '../../helpers/mainnet-one-click-prices';
import type { SavedSwapHolding } from '../../helpers/mainnet-swap-checkpoint';
import {
  assertMainnetSwapReverseCap,
  assertMainnetSwapReverseReceipt,
  attributedForwardProceeds,
  attributeSwapUsdtAfter,
  planMainnetSwapLoop,
  realizedSwapLoss,
  SWAP_LOSS_CAP,
  SWAP_TX_FEE_MULTIPLE,
  swapSearchAmounts
} from '../../helpers/mainnet-swap-plan';
import {
  cachedSolverRegistry,
  prepareMainnetSwapReview,
  readLiveSwapLeg,
  swapDisplayAmount
} from '../../helpers/mainnet-swap-ui';
import { readLineage } from '../../helpers/swap';
import { BadgeEarnedSheetError } from '../../helpers/wallet-page';
import { nightlyAmount, nightlyDuration, observeNightly, observedStage } from '../../reporting/nightly-observation';

const PRICE_IDS: Record<string, string> = {
  USDC: 'usd-coin',
  USDCX: 'usd-coin',
  USDT: 'tether'
};
const FILL_TIMEOUT_MS = 10 * 60_000;
const CLAIM_TIMEOUT_MS = 6 * 60_000;
const MAX_CLAIM_CALL_MS = 240_000;

test.use({ injectFeeFaucet: false });
test.describe.configure({ mode: 'serial', retries: 0 });
test.skip(process.env.E2E_NETWORK !== 'mainnet', 'mainnet solver swap loop');

const toSwapHolding = (saved: SavedSwapHolding) => ({
  ...saved,
  balance: BigInt(saved.balance),
  usdMicros: BigInt(saved.usdMicros)
});

function writeSwapSummary(summary: Record<string, unknown>, lines: string[]): void {
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/mainnet-swap-summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync('test-results/mainnet-swap-summary.md', `${lines.join('\n')}\n`);
}

async function hydrateSolverUsdcxUsdt(wallet: GuardianAwareWalletPage) {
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
          const parsed = cachedSolverRegistry(stored.config, stored.derived, stored.tokenLists);
          if (!parsed.tokenListLoaded) return false;
          accepted = parsed;
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 90_000, intervals: [1_000], message: 'mainnet solver registry and token list did not hydrate' }
    )
    .toBe(true);
  if (!accepted) throw new Error('No accepted mainnet solver registry');

  const prices = await fetchMainnetOneClickUsdPrices([...new Set(Object.values(PRICE_IDS))]);
  const tokens: SavedSwapHolding[] = [];
  for (const token of accepted.pairs.tokens) {
    const symbol = token.ticker.toUpperCase();
    if (symbol !== 'USDCX' && symbol !== 'USDT') continue;
    const faucetId = await hexFaucetToBech32(wallet, token.faucetId);
    const asset = accepted.priceAssets.get(faucetId.split('_')[0] ?? '') ?? token.binanceAsset ?? symbol;
    const priceId = PRICE_IDS[asset.toUpperCase()];
    const usdMicros = priceId ? prices.usdMicrosById[priceId] : undefined;
    if (!usdMicros) throw new Error(`Missing USD price for ${token.ticker}`);
    tokens.push({
      faucetId,
      hex: token.faucetId,
      symbol: token.ticker,
      decimals: token.decimals,
      balance: (await vaultBalanceByFaucetId(wallet.page, faucetId)).toString(),
      usdMicros: usdMicros.toString()
    });
  }

  const nativeFaucetId = await walletDiscoveredNativeFaucetId(wallet.page);
  const baseFee = await walletDiscoveredBaseFee(wallet.page);
  if (!nativeFaucetId || baseFee === null || !Number.isSafeInteger(baseFee) || baseFee <= 0) {
    throw new Error('Wallet did not discover the native fee asset or positive base fee');
  }
  const usdcx = tokens.find(token => token.symbol.toUpperCase() === 'USDCX' && token.faucetId === nativeFaucetId);
  const usdt = tokens.find(token => token.symbol.toUpperCase() === 'USDT');
  if (!usdcx || !usdt) {
    throw new Error('Mainnet solver registry does not list both native USDCX and USDT');
  }
  return { service: accepted.service, usdcx, usdt, baseFee: BigInt(baseFee), pricedAt: prices.pricesUpdatedAt };
}

async function waitForSwapFill(wallet: GuardianAwareWalletPage, orderId: string, label: string): Promise<void> {
  let state: string | null = 'pending';
  await expect
    .poll(
      async () => {
        await wallet.triggerSync(true);
        const lineage = await readLineage(wallet, orderId);
        if (lineage.ok) {
          state = lineage.state;
          if (lineage.state === 'filled' || lineage.state === 'reclaimed') return lineage.state;
        }
        return 'pending';
      },
      {
        timeout: FILL_TIMEOUT_MS,
        intervals: [10_000],
        message: `${label} order ${orderId} did not reach a terminal state within ${FILL_TIMEOUT_MS}ms`
      }
    )
    .not.toBe('pending');
  if (state === 'reclaimed') {
    throw new Error(`${label} swap order ${orderId} was reclaimed instead of filled`);
  }
}

async function executeSwapLeg(
  wallet: GuardianAwareWalletPage,
  service: string,
  offered: SavedSwapHolding,
  requested: SavedSwapHolding,
  amount: bigint,
  minimum: bigint,
  label: 'forward' | 'reverse',
  observe: ReturnType<typeof observeNightly>,
  receiveBase: bigint,
  reverseFeeReserve = 0n
): Promise<{ orderId: string; minimumReceive: bigint }> {
  const beforeIds = new Set(
    (await readTransactionRows(wallet.page))
      .filter(row => row.type === 'swap' && isOwnTransactionRow(row))
      .map(row => row.id)
  );
  const prepared = await prepareMainnetSwapReview(
    wallet,
    service,
    offered,
    requested,
    amount,
    minimum,
    observe,
    '7d',
    minimumReceive => {
      observe(
        {
          outcome: 'executed',
          offered: nightlyAmount(offered, amount),
          minimum: nightlyAmount(requested, BigInt(minimumReceive))
        },
        { key: 'execution', origin: 'wallet_ui', status: 'in_progress' }
      );
    }
  );
  const expectedReceiveFloor = receiveBase - reverseFeeReserve + BigInt(prepared.minimumReceive);
  await observedStage(observe, { key: 'submission', origin: 'wallet_ui', errorCode: 'submission_failed' }, () =>
    prepared.submit()
  );

  let rowId: string | undefined;
  await expect
    .poll(
      async () => {
        const fresh = (await readTransactionRows(wallet.page)).filter(
          row => row.type === 'swap' && isOwnTransactionRow(row) && !beforeIds.has(row.id)
        );
        if (fresh.length > 1) throw new Error(`Ambiguous ${label} swap rows (${fresh.length})`);
        rowId = fresh[0]?.id;
        return rowId ?? '';
      },
      { timeout: 120_000, message: `${label} swap row did not appear` }
    )
    .not.toBe('');

  const completed = await waitForTransactionRow(
    wallet.page,
    rowId!,
    row => row?.status === TxStatus.Completed || row?.status === TxStatus.Failed,
    { what: `${label} swap transaction`, timeoutMs: 300_000 }
  );
  if (completed.status !== TxStatus.Completed || completed.extraInputs?.orderId === undefined) {
    throw new Error(
      `${label} swap transaction failed (status=${completed.status}, error=${completed.error ?? 'none'})`
    );
  }
  const orderId = String(completed.extraInputs.orderId);
  await observedStage(
    observe,
    { key: 'order', origin: 'sdk_read', timeoutMs: FILL_TIMEOUT_MS, errorCode: 'order_outcome_unconfirmed' },
    () => waitForSwapFill(wallet, orderId, label)
  );
  await observedStage(
    observe,
    { key: 'claim', origin: 'wallet_ui', timeoutMs: CLAIM_TIMEOUT_MS, errorCode: 'claim_unconfirmed' },
    async () => {
      const claimDeadline = Date.now() + CLAIM_TIMEOUT_MS;
      await expect
        .poll(
          async () => {
            await wallet.triggerSync(true);
            const hasPending = await wallet.page.evaluate(async () => {
              const storage = await new Promise<{ miden_sync_data?: { notes?: unknown[] } }>(resolve => {
                chrome.storage.local.get(['miden_sync_data'], items => resolve(items));
              });
              return Array.isArray(storage?.miden_sync_data?.notes) && storage.miden_sync_data.notes.length > 0;
            });
            const remainingMs = claimDeadline - Date.now();
            if (hasPending && remainingMs > 0) {
              await wallet
                .claimAllNotes(Math.min(Math.max(1, Math.floor(remainingMs / 2)), MAX_CLAIM_CALL_MS))
                .catch((error: unknown) => {
                  if (error instanceof BadgeEarnedSheetError) throw error;
                });
            }
            const refreshMs = claimDeadline - Date.now();
            if (refreshMs > 0) {
              await wallet.refreshBalancesLanded(Math.max(1, Math.min(90_000, refreshMs)));
            }
            return vaultBalanceByFaucetId(wallet.page, requested.faucetId);
          },
          {
            timeout: CLAIM_TIMEOUT_MS,
            intervals: [10_000],
            message: `${label} swap payback for order ${orderId} did not settle to ${expectedReceiveFloor}`
          }
        )
        .toBeGreaterThanOrEqual(expectedReceiveFloor);
    }
  );
  return { orderId, minimumReceive: BigInt(prepared.minimumReceive) };
}

test('Guardian swaps USDCX to USDT and back through the wallet UI', async ({ walletB }, info) => {
  test.setTimeout(1_800_000);
  const keyPair = process.env.E2E_MAINNET_GUARDIAN_KEY_PAIR?.trim();
  if (!keyPair) throw new Error('E2E_MAINNET_GUARDIAN_KEY_PAIR is unset');

  const observeForward = observeNightly(info, {
    key: 'swap-forward',
    kind: 'swap',
    surface: 'wallet_ui',
    provider: 'solver',
    sourceNetwork: 'Miden',
    destinationNetwork: 'Miden'
  });
  const observeReverse = observeNightly(info, {
    key: 'swap-reverse',
    kind: 'swap',
    surface: 'wallet_ui',
    provider: 'solver',
    sourceNetwork: 'Miden',
    destinationNetwork: 'Miden'
  });

  let forwardOrderId: string | undefined;
  let reverseOrderId: string | undefined;
  try {
    const { live, usdcxBefore, usdtBefore } = await observedStage(
      observeForward,
      { key: 'wallet_session', origin: 'wallet_ui', errorCode: 'test_failed' },
      async () => {
        await walletB.recoverGuardianFromHotKey(keyPair);
        await walletB.triggerSync(true);
        await walletB.claimAllNotes(MAX_CLAIM_CALL_MS);
        await walletB.refreshBalancesLanded(90_000);
        const hydrated = await hydrateSolverUsdcxUsdt(walletB);
        return {
          live: hydrated,
          usdcxBefore: await vaultBalanceByFaucetId(walletB.page, hydrated.usdcx.faucetId),
          usdtBefore: await vaultBalanceByFaucetId(walletB.page, hydrated.usdt.faucetId)
        };
      }
    );
    const perTx = SWAP_TX_FEE_MULTIPLE * live.baseFee;
    const roundTripFeeBudget = 6n * perTx;
    const feeReserve = 2n * roundTripFeeBudget;
    const searchAmounts = swapSearchAmounts(toSwapHolding({ ...live.usdcx, balance: usdcxBefore.toString() }));
    if (searchAmounts.length === 0 || usdcxBefore < (searchAmounts[0] ?? 0n) + feeReserve) {
      throw new Error(`Guardian USDCX balance ${usdcxBefore} is below the swap minimum plus reserve ${feeReserve}`);
    }

    let selected:
      | {
          amount: bigint;
          forwardMinimum: bigint;
          reverseMinimum: bigint;
          worstCaseLossUsdMicros: bigint;
        }
      | undefined;
    let lastError: unknown;
    for (const amount of searchAmounts) {
      if (usdcxBefore < amount + feeReserve) break;
      try {
        const forward = await readLiveSwapLeg(live.service, live.usdcx, live.usdt, amount, observeForward);
        const reverse = await readLiveSwapLeg(
          live.service,
          live.usdt,
          live.usdcx,
          forward.minimumReceive,
          observeReverse
        );
        const plan = planMainnetSwapLoop({
          forward,
          reverse,
          native: toSwapHolding({ ...live.usdcx, balance: usdcxBefore.toString() }),
          baseFee: live.baseFee,
          recoveryTxs: 2n
        });
        selected = {
          amount,
          forwardMinimum: forward.minimumReceive,
          reverseMinimum: reverse.minimumReceive,
          worstCaseLossUsdMicros: plan.worstCaseLossUsdMicros
        };
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!selected) {
      throw new Error(
        `No fillable USDCX <-> USDT round-trip quote within $${swapDisplayAmount(SWAP_LOSS_CAP, 6)}: ` +
          `${lastError instanceof Error ? lastError.message : String(lastError)}`
      );
    }

    const forwardTiming = nightlyDuration();
    const forwardLeg = await executeSwapLeg(
      walletB,
      live.service,
      live.usdcx,
      live.usdt,
      selected.amount,
      selected.forwardMinimum,
      'forward',
      observeForward,
      usdtBefore
    );
    forwardOrderId = forwardLeg.orderId;
    await walletB.refreshBalancesLanded(90_000);
    const usdcxAfterForward = await vaultBalanceByFaucetId(walletB.page, live.usdcx.faucetId);
    const usdtAfterForward = await vaultBalanceByFaucetId(walletB.page, live.usdt.faucetId);
    const usdtReceived = usdtAfterForward - usdtBefore;
    expect(usdtReceived, 'USDT received from forward swap').toBeGreaterThanOrEqual(forwardLeg.minimumReceive);
    observeForward(
      { outcome: 'usable_receipt', received: nightlyAmount(live.usdt, usdtReceived) },
      { key: 'usable_receipt', origin: 'wallet_assertion', status: 'passed', ...forwardTiming() }
    );

    // Use the exact received delta (capped against an unrelated inbound USDT deposit during the forward leg).
    const reverseOffer = attributedForwardProceeds(usdtReceived, forwardLeg.minimumReceive);
    const excessUsdtDeposit = usdtReceived - reverseOffer;
    const reverseQuote = await readLiveSwapLeg(live.service, live.usdt, live.usdcx, reverseOffer, observeReverse);
    assertMainnetSwapReverseCap({
      forwardOffer: { ...toSwapHolding({ ...live.usdcx, balance: usdcxBefore.toString() }), amount: selected.amount },
      reverseOffer: { ...toSwapHolding({ ...live.usdt, balance: usdtAfterForward.toString() }), amount: reverseOffer },
      reverseMinimumReceive: reverseQuote.minimumReceive,
      native: toSwapHolding({ ...live.usdcx, balance: usdcxBefore.toString() }),
      baseFee: live.baseFee,
      recoveryTxs: 2n
    });
    const reverseTiming = nightlyDuration();
    const reverseLeg = await executeSwapLeg(
      walletB,
      live.service,
      live.usdt,
      live.usdcx,
      reverseOffer,
      reverseQuote.minimumReceive,
      'reverse',
      observeReverse,
      usdcxAfterForward,
      2n * perTx
    );
    reverseOrderId = reverseLeg.orderId;
    await walletB.refreshBalancesLanded(90_000);
    const usdcxAfter = await vaultBalanceByFaucetId(walletB.page, live.usdcx.faucetId);
    const usdtAfter = await vaultBalanceByFaucetId(walletB.page, live.usdt.faucetId);
    assertMainnetSwapReverseReceipt({
      usdcxBefore,
      usdcxAfterForward,
      usdcxAfter,
      principal: selected.amount,
      roundTripFeeBudget,
      reverseFeeReserve: 2n * perTx,
      reverseMinimumReceive: reverseLeg.minimumReceive
    });
    const attributedUsdtAfter = attributeSwapUsdtAfter(usdtAfter, excessUsdtDeposit);
    const observedUsdcxReceived = usdcxAfter > usdcxAfterForward ? usdcxAfter - usdcxAfterForward : 0n;
    expect(observedUsdcxReceived, 'Reverse swap observed USDCX delta must be positive').toBeGreaterThanOrEqual(1n);

    const lossUsdMicros = realizedSwapLoss([
      { before: toSwapHolding({ ...live.usdcx, balance: usdcxBefore.toString() }), after: usdcxAfter },
      { before: toSwapHolding({ ...live.usdt, balance: usdtBefore.toString() }), after: attributedUsdtAfter }
    ]);
    expect(
      lossUsdMicros,
      `round-trip loss $${swapDisplayAmount(lossUsdMicros, 6)} exceeded $${swapDisplayAmount(SWAP_LOSS_CAP, 6)}`
    ).toBeLessThanOrEqual(SWAP_LOSS_CAP);

    observeReverse(
      { outcome: 'full_swap_asserted', received: nightlyAmount(live.usdcx, observedUsdcxReceived) },
      { key: 'usable_receipt', origin: 'wallet_assertion', status: 'passed', ...reverseTiming() }
    );

    writeSwapSummary(
      {
        status: 'passed',
        pair: 'USDCX -> USDT -> USDCX',
        principal: selected.amount.toString(),
        usdtReceived: usdtReceived.toString(),
        reverseOffer: reverseOffer.toString(),
        observedUsdcxReceived: observedUsdcxReceived.toString(),
        forwardOrderId: forwardLeg.orderId,
        reverseOrderId: reverseLeg.orderId,
        lossUsdMicros: lossUsdMicros.toString(),
        lossCapUsdMicros: SWAP_LOSS_CAP.toString(),
        pricedAt: live.pricedAt
      },
      [
        '### Mainnet solver swap (USDCX <-> USDT)',
        '- Status: PASS',
        `- Principal: ${swapDisplayAmount(selected.amount, live.usdcx.decimals)} USDCX`,
        `- Forward order: ${forwardLeg.orderId} (received ${swapDisplayAmount(usdtReceived, live.usdt.decimals)} USDT)`,
        `- Reverse order: ${reverseLeg.orderId}`,
        `- Realized loss: $${swapDisplayAmount(lossUsdMicros, 6)} / $${swapDisplayAmount(SWAP_LOSS_CAP, 6)} cap`
      ]
    );
  } catch (error) {
    const reason = sanitizedErrorCause(error, process.env);
    writeSwapSummary(
      {
        status: 'failed',
        pair: 'USDCX -> USDT -> USDCX',
        forwardOrderId: forwardOrderId ?? null,
        reverseOrderId: reverseOrderId ?? null,
        error: reason
      },
      [
        '### Mainnet solver swap (USDCX <-> USDT)',
        '- Status: FAIL',
        `- Forward/reverse orders: ${forwardOrderId ?? 'none'} / ${reverseOrderId ?? 'none'}`,
        `- Error: ${reason}`
      ]
    );
    throw error;
  }
});
