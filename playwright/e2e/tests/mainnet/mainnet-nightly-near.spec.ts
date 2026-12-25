import { Endpoint, NoteId, RpcClient } from '@miden-sdk/miden-sdk';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, erc20Abi, formatUnits, getAddress, http, isHash } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';

import { sanitizedErrorCause } from '../../../../scripts/mainnet-log-tail.mjs';
import { withRpcTimeout } from '../../../../src/lib/miden-chain/rpc-timeout';
import {
  assertOneClickQuoteBinding,
  fetchOneClickStatus,
  OneClickHttpError,
  requestOneClickQuote,
  submitOneClickDeposit
} from '../../../../src/lib/one-click/client';
import { assertOneClickFundingDeadline } from '../../../../src/lib/one-click/deadline';
import type { OneClickQuoteRequest, OneClickStatusResponse } from '../../../../src/lib/one-click/types';
import { getEnvironmentConfig } from '../../config/environments';
import { expect, test } from '../../fixtures/two-wallets';
import {
  fromBaseUnits,
  vaultBalanceByFaucetId,
  walletDiscoveredBaseFee,
  walletDiscoveredNativeFaucetId
} from '../../helpers/balance-truth';
import { readTransactionRows, readTransactionRowsWithBytes, TxStatus, waitForSendRow } from '../../helpers/history';
import { mainnetRpc } from '../../helpers/mainnet-bridge-sources';
import { extractForwardErc20Received } from '../../helpers/mainnet-erc20-receipt';
import { MAINNET_LOOP_LOSS_CAP, realizedMainnetLoopLoss } from '../../helpers/mainnet-loop-budget';
import { canonicalMainnetLoopFaucet } from '../../helpers/mainnet-loop-config';
import {
  readMainnetMidenOutputCandidates,
  TransientIndexerError,
  waitForMainnetMidenOwnNoteCreator
} from '../../helpers/mainnet-miden-indexer';
import { matchesMainnetNearMidenSource } from '../../helpers/mainnet-near-evm';
import { signedMainnetNearFees, usesMainnetNearSignedEconomics } from '../../helpers/mainnet-near-plan';
import { loadMainnetOneClickSetup } from '../../helpers/mainnet-one-click-config';
import { readMainnetEvmHolding } from '../../helpers/mainnet-one-click-evm';
import { createMainnetOneClickOriginFetcher } from '../../helpers/mainnet-one-click-origin';
import {
  MAINNET_ONE_CLICK_DRY_PROBES_PER_CANDIDATE,
  searchSmallestViableAmount,
  tokenValueUsdMicro
} from '../../helpers/mainnet-one-click-plan';
import { fetchMainnetOneClickUsdPrices, mainnetOneClickPriceId } from '../../helpers/mainnet-one-click-prices';
import {
  captureMainnetNearIntentsQuote,
  openMainnetNearIntentsDeposit,
  readMainnetNearIntentsDeposit
} from '../../helpers/mainnet-one-click-ui';
import { armRecallBlocks } from '../../helpers/recall';
import { BadgeEarnedSheetError } from '../../helpers/wallet-page';
import { nightlyAmount, nightlyDuration, observeNightly, observedStage } from '../../reporting/nightly-observation';

const ARBITRUM_CHAIN_ID = 42161;
/** 15-minute quote deadline so normal Miden proving and block inclusion do not trigger QUOTE_EXPIRED refunds. */
const NEAR_QUOTE_DEADLINE_MS = 15 * 60_000;
const SETTLE_TIMEOUT_MS = 12 * 60_000;
const CLAIM_TIMEOUT_MS = 6 * 60_000;
const MAX_CLAIM_CALL_MS = 240_000;
const MIDEN_TX_FEE_MULTIPLE = 30n;
const MIDEN_TX_COUNT = 2n;

test.use({ injectFeeFaucet: false });
test.describe.configure({ mode: 'serial', retries: 0 });
test.skip(process.env.E2E_NETWORK !== 'mainnet', 'mainnet NEAR 1Click Arbitrum loop');
test.skip(!process.env.E2E_MAINNET_EVM_KEY, 'E2E_MAINNET_EVM_KEY is unset');

function writeNearSummary(summary: Record<string, unknown>, lines: string[]): void {
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/mainnet-near-summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync('test-results/mainnet-near-summary.md', `${lines.join('\n')}\n`);
}

/** Exclude both the creator tx hash and output note id when identifying 1Click refund hashes. */
function extractRefundHashes(settled: OneClickStatusResponse, sourceHash: string, sourceNoteId: string): string[] {
  const excluded = new Set([sourceHash.toLowerCase(), sourceNoteId.toLowerCase()]);
  const all = [...settled.swapDetails.destinationChainTxHashes, ...settled.swapDetails.originChainTxHashes].map(
    entry => entry.hash
  );
  return [...new Set(all.filter(hash => !excluded.has(hash.toLowerCase())))];
}

function isTransientOneClickError(error: unknown): boolean {
  if (error instanceof OneClickHttpError) return error.status === 429 || error.status >= 500;
  if (error instanceof TypeError) return true;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return true;
  return error instanceof Error && /1Click request timed out/i.test(error.message);
}

async function resolvePrincipalOutputNoteId(
  outputNoteIds: readonly string[],
  faucetHex: string,
  principal: bigint,
  timeoutMs = 60_000
): Promise<string> {
  if (outputNoteIds.length === 1 && outputNoteIds[0]) return outputNoteIds[0];
  const deadline = Date.now() + timeoutMs;
  const endpointUrl = getEnvironmentConfig().rpcUrl;
  let matchedId = '';
  let lastCount = 0;
  let lastError: unknown;
  await expect
    .poll(
      async () => {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) return '';
        // Fresh RpcClient per non-overlapping attempt prevents reusing a timed-out or trapped WASM handle.
        const rpc = new RpcClient(new Endpoint(endpointUrl));
        let inFlight: Promise<unknown> | undefined;
        let runtimeError = false;
        try {
          // Allocate fresh NoteId handles per attempt because getNotesById moves handles into Rust/WASM.
          const parsed = outputNoteIds.map(id => NoteId.fromHex(id));
          const notes = await withRpcTimeout(
            () => {
              const call = rpc.getNotesById(parsed);
              inFlight = call;
              return call;
            },
            'NEAR output note lookup',
            { timeoutMs: Math.max(1, Math.min(15_000, remainingMs)), retries: 0 }
          );
          inFlight = undefined;
          const matches = notes.filter(note =>
            (note.note?.assets().fungibleAssets() ?? []).some(
              asset =>
                asset.faucetId().toString().toLowerCase() === faucetHex.toLowerCase() && asset.amount() === principal
            )
          );
          lastCount = matches.length;
          lastError = undefined;
          matchedId = matches.length === 1 && matches[0] ? matches[0].noteId.toString() : '';
          return matchedId;
        } catch (error) {
          if (error instanceof WebAssembly.RuntimeError) {
            runtimeError = true;
            lastError = error;
            throw error;
          }
          lastError = error;
          return '';
        } finally {
          let settled = inFlight === undefined;
          if (inFlight) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              inFlight.then(
                () => {
                  settled = true;
                },
                err => {
                  if (err instanceof WebAssembly.RuntimeError) runtimeError = true;
                  settled = true;
                }
              ),
              new Promise<void>(resolve => {
                timer = setTimeout(resolve, 2_000);
              })
            ]).finally(() => {
              if (timer !== undefined) clearTimeout(timer);
            });
          }
          if (settled && !runtimeError) rpc.free();
        }
      },
      {
        timeout: timeoutMs,
        intervals: [2_000],
        message: `Expected exactly one output note carrying ${principal} of ${faucetHex} within ${timeoutMs}ms`
      }
    )
    .not.toBe('')
    .catch(() => {
      const detail = lastError ? ` error=${lastError instanceof Error ? lastError.message : String(lastError)}` : '';
      throw new Error(
        `Expected exactly one output note carrying ${principal} of ${faucetHex} within ${timeoutMs}ms (last=${lastCount}${detail})`,
        lastError ? { cause: lastError } : undefined
      );
    });
  return matchedId;
}

test('Guardian bridges USDCX to Arbitrum USDC and back via NEAR 1Click', async ({ walletB }, info) => {
  test.setTimeout(2_100_000);
  const testDeadline = Date.now() + 1_950_000;
  const keyPair = process.env.E2E_MAINNET_GUARDIAN_KEY_PAIR?.trim();
  const rawEvmKey = (process.env.E2E_MAINNET_EVM_KEY?.trim() ?? '').replace(/^0x/, '');
  if (!keyPair || !/^[0-9a-f]{64}$/i.test(rawEvmKey)) {
    throw new Error('E2E_MAINNET_GUARDIAN_KEY_PAIR and valid E2E_MAINNET_EVM_KEY are required');
  }

  const observeForward = observeNightly(info, {
    key: 'near-forward',
    kind: 'bridge',
    surface: 'wallet_ui',
    provider: 'NEAR',
    sourceNetwork: 'Miden',
    destinationNetwork: 'Arbitrum'
  });
  const observeReverse = observeNightly(info, {
    key: 'near-reverse',
    kind: 'bridge',
    surface: 'wallet_ui_and_helper',
    provider: 'NEAR',
    sourceNetwork: 'Arbitrum',
    destinationNetwork: 'Miden'
  });

  const evmAccount = privateKeyToAccount(`0x${rawEvmKey}`);
  const publicClient = createPublicClient({
    chain: arbitrum,
    transport: http(mainnetRpc(ARBITRUM_CHAIN_ID), { retryCount: 0 })
  });
  const walletClient = createWalletClient({
    account: evmAccount,
    chain: arbitrum,
    transport: http(mainnetRpc(ARBITRUM_CHAIN_ID), { retryCount: 0 })
  });

  let wroteSummary = false;
  let sourceHash: string | undefined;
  let sourceNoteId: string | undefined;
  let forwardEvmHash: string | undefined;
  let reverseTxHash: string | undefined;
  let reverseDestHash: string | undefined;
  try {
    // Automatically sweeps any pending refund note (such as a prior expired 1Click refund) before reading balances.
    await walletB.recoverGuardianFromHotKey(keyPair);
    await walletB.triggerSync(true);
    await walletB.claimAllNotes(MAX_CLAIM_CALL_MS);
    await walletB.refreshBalancesLanded(90_000);

    const guardianAddress = await walletB.getAccountAddress();
    const guardianHex = canonicalMainnetLoopFaucet(guardianAddress);
    const setup = await loadMainnetOneClickSetup(fetch, fetch, walletB.extensionId);
    if (!setup) throw new Error('Owned nightly token/config overlay is required for NEAR 1Click');

    const nativeFaucet = await walletDiscoveredNativeFaucetId(walletB.page);
    const baseFee = await walletDiscoveredBaseFee(walletB.page);
    if (!nativeFaucet || baseFee === null || baseFee < 1) throw new Error('Missing native fee asset or base fee');
    const nativeHex = canonicalMainnetLoopFaucet(nativeFaucet);
    const verifiedNative = setup.config.midenAssets.find(
      asset => canonicalMainnetLoopFaucet(asset.faucetId) === nativeHex
    );
    const nativeAsset = setup.assets.find(asset => asset.assetId === verifiedNative?.assetId);
    const arbAsset = setup.assets.find(
      asset =>
        asset.chainId === ARBITRUM_CHAIN_ID &&
        asset.symbol.toUpperCase() === 'USDC' &&
        asset.decimals === 6 &&
        asset.contractAddress &&
        asset.contractAddress !== 'native'
    );
    if (!verifiedNative || !nativeAsset || !arbAsset?.contractAddress) {
      throw new Error('Missing verified NEAR 1Click USDCX <-> Arbitrum USDC asset binding');
    }
    const arbUsdc = getAddress(arbAsset.contractAddress);

    const midenBefore = await vaultBalanceByFaucetId(walletB.page, nativeFaucet);
    const evmBefore = await readMainnetEvmHolding(arbAsset, evmAccount.address);
    const midenFeeBudget = BigInt(baseFee) * MIDEN_TX_FEE_MULTIPLE * MIDEN_TX_COUNT;
    const evmGasFloor = evmBefore.gasReserveWei * 2n;
    if (evmBefore.nativeBalanceWei < evmGasFloor) {
      throw new Error(`Arbitrum ETH ${evmBefore.nativeBalanceWei} is below gas floor ${evmGasFloor}`);
    }
    if (midenBefore <= midenFeeBudget) {
      throw new Error(`Guardian USDCX ${midenBefore} cannot cover reserve ${midenFeeBudget}`);
    }

    const nativePriceId = mainnetOneClickPriceId(nativeAsset, verifiedNative);
    const tokenPriceId = mainnetOneClickPriceId(arbAsset, verifiedNative);
    const prices = await fetchMainnetOneClickUsdPrices([...new Set([nativePriceId, tokenPriceId, 'ethereum'])]);
    const nativePrice = prices.usdMicrosById[nativePriceId];
    const tokenPrice = prices.usdMicrosById[tokenPriceId];
    const ethPrice = prices.usdMicrosById.ethereum;
    if (!nativePrice || !tokenPrice || !ethPrice) throw new Error('Missing USD prices for NEAR reserve checks');

    const fetcher = createMainnetOneClickOriginFetcher(setup.config.serviceUrl, walletB.extensionId);
    const signedEconomics = usesMainnetNearSignedEconomics(setup.config);
    const available = midenBefore - midenFeeBudget;
    const maxPrincipal = (10_000_000n * 1_000_000n) / nativePrice;
    const quoteLoss = (quote: Awaited<ReturnType<typeof requestOneClickQuote>>, inPrice: bigint, outPrice: bigint) => {
      const input = tokenValueUsdMicro(BigInt(quote.quote.amountIn), 6, inPrice, true);
      const output = tokenValueUsdMicro(BigInt(quote.quote.minAmountOut), 6, outPrice, false);
      const market = input > output ? input - output : 0n;
      if (signedEconomics) return market + signedMainnetNearFees(quote, inPrice, outPrice);
      const refundFeeRaw = quote.quote.refundFee;
      const withdrawFeeRaw = quote.quote.withdrawFee ?? '0';
      if (typeof refundFeeRaw !== 'string' || !/^\d+$/.test(refundFeeRaw) || !/^\d+$/.test(withdrawFeeRaw)) {
        throw new Error('Unsigned 1Click quote is missing valid refundFee/withdrawFee');
      }
      return (
        market +
        tokenValueUsdMicro(BigInt(refundFeeRaw), 6, inPrice, true) +
        tokenValueUsdMicro(BigInt(withdrawFeeRaw), 6, outPrice, true)
      );
    };

    const makeQuoteRequest = (
      originAsset: typeof nativeAsset,
      destinationAsset: typeof arbAsset,
      amount: bigint,
      refundTo: string,
      recipient: string
    ): OneClickQuoteRequest => ({
      originAsset,
      destinationAsset,
      amount: amount.toString(),
      refundTo,
      recipient,
      deadline: new Date(Date.now() + NEAR_QUOTE_DEADLINE_MS).toISOString(),
      slippageTolerance: 100
    });

    let lastQuoteError: string | undefined;
    const planned = await searchSmallestViableAmount({
      firstAmount: 1n,
      maximumAmount: available < maxPrincipal ? available : maxPrincipal,
      attempts: MAINNET_ONE_CLICK_DRY_PROBES_PER_CANDIDATE,
      quote: async amount => {
        try {
          const forward = await requestOneClickQuote(
            setup.config,
            makeQuoteRequest(nativeAsset, arbAsset, amount, guardianAddress, evmAccount.address),
            !signedEconomics,
            fetcher
          );
          if (BigInt(forward.quote.minAmountOut) <= 0n) return undefined;
          const reverse = await requestOneClickQuote(
            setup.config,
            makeQuoteRequest(
              arbAsset,
              nativeAsset,
              BigInt(forward.quote.minAmountOut),
              evmAccount.address,
              guardianAddress
            ),
            !signedEconomics,
            fetcher
          );
          if (BigInt(reverse.quote.minAmountOut) <= 0n) return undefined;
          const worstCase =
            quoteLoss(forward, nativePrice, tokenPrice) +
            quoteLoss(reverse, tokenPrice, nativePrice) +
            tokenValueUsdMicro(midenFeeBudget, 6, nativePrice, true) +
            tokenValueUsdMicro(evmBefore.gasReserveWei, 18, ethPrice, true);
          if (worstCase > MAINNET_LOOP_LOSS_CAP) return undefined;
          return { forward, reverse, worstCase };
        } catch (error) {
          if (
            !(error instanceof OneClickHttpError) ||
            error.status !== 400 ||
            /invalid_recipient|invalid_asset/i.test(error.code ?? '')
          ) {
            throw error;
          }
          lastQuoteError = error.code ? `${error.message} (code=${error.code})` : error.message;
          return undefined;
        }
      }
    }).catch(error => {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (lastQuoteError !== undefined && errorMessage.includes('No viable 1Click quote found')) {
        const safeLast = sanitizedErrorCause({ message: lastQuoteError }, process.env);
        throw new Error(`${errorMessage} (${safeLast})`, { cause: error });
      }
      throw error;
    });

    // Reuse the signed-economics wet quote directly; otherwise request a fresh wet quote with a 15-minute deadline.
    const forwardTiming = nightlyDuration();
    const forwardQuote = signedEconomics
      ? planned.quote.forward
      : await requestOneClickQuote(
          setup.config,
          makeQuoteRequest(nativeAsset, arbAsset, planned.amount, guardianAddress, evmAccount.address),
          false,
          fetcher
        );
    const depositAddress = forwardQuote.quote.depositAddress;
    if (!depositAddress || forwardQuote.quote.depositMemo !== undefined || !forwardQuote.quoteRequest.deadline) {
      throw new Error('NEAR forward quote requires a simple deposit address and deadline');
    }
    assertOneClickFundingDeadline(forwardQuote.quoteRequest.deadline, forwardQuote.quote.deadline);
    const forwardMinOut = BigInt(forwardQuote.quote.minAmountOut);
    const plannedForwardMinOut = BigInt(planned.quote.forward.quote.minAmountOut);
    if (forwardMinOut <= 0n || forwardMinOut < plannedForwardMinOut) {
      throw new Error(
        `NEAR forward wet quote minAmountOut ${forwardMinOut} fell below planned ${plannedForwardMinOut}`
      );
    }
    const forwardRoundTripLoss =
      quoteLoss(forwardQuote, nativePrice, tokenPrice) +
      quoteLoss(planned.quote.reverse, tokenPrice, nativePrice) +
      tokenValueUsdMicro(midenFeeBudget, 6, nativePrice, true) +
      tokenValueUsdMicro(evmBefore.gasReserveWei, 18, ethPrice, true);
    if (forwardRoundTripLoss > MAINNET_LOOP_LOSS_CAP) {
      throw new Error(`NEAR forward quote combined loss $${formatUnits(forwardRoundTripLoss, 6)} exceeds cap`);
    }

    // Send principal as plain P2ID via the real wallet Send UI.
    await armRecallBlocks(walletB.page, null);
    await walletB.prepareSendReview({
      recipientAddress: depositAddress,
      amount: fromBaseUnits(planned.amount, 6),
      isPrivate: false,
      tokenSymbol: 'USDCX'
    });
    await walletB.page.getByTestId('review-advanced-options-toggle').click();
    await expect(walletB.page.getByTestId('review-row-expiration')).toBeVisible();
    await expect(walletB.page.getByTestId('review-recall-note')).toHaveCount(0);
    await observedStage(
      observeForward,
      { key: 'submission', origin: 'wallet_ui', errorCode: 'submission_failed' },
      () => walletB.submitSendReview()
    );
    observeForward({
      outcome: 'executed',
      offered: nightlyAmount({ symbol: 'USDCx', decimals: 6 }, planned.amount),
      minimum: nightlyAmount({ symbol: 'USDC', decimals: 6 }, BigInt(forwardQuote.quote.minAmountOut))
    });

    const queued = await waitForSendRow(walletB.page, {
      recipient: depositAddress,
      amountBaseUnits: planned.amount,
      status: TxStatus.Completed,
      requireTransactionId: true,
      timeoutMs: 300_000
    });
    const row = (await readTransactionRowsWithBytes(walletB.page, 'send')).find(entry => entry.id === queued.id);
    if (!row?.transactionId || !isHash(row.transactionId) || !row.outputNoteIds?.length) {
      throw new Error('Completed NEAR forward send row is missing tx hash or output notes');
    }
    const resolvedSourceNoteId = await resolvePrincipalOutputNoteId(row.outputNoteIds, nativeHex, planned.amount);
    sourceNoteId = resolvedSourceNoteId;
    const creator = await waitForMainnetMidenOwnNoteCreator(
      resolvedSourceNoteId,
      guardianHex,
      AbortSignal.timeout(120_000)
    );
    const resolvedSourceHash = creator.transactionId.toLowerCase();
    sourceHash = resolvedSourceHash;
    if (resolvedSourceHash !== row.transactionId.toLowerCase()) {
      throw new Error(`NEAR forward creator tx ${resolvedSourceHash} differs from wallet row ${row.transactionId}`);
    }
    await walletB.refreshBalancesLanded(90_000);
    const midenAfterForward = await vaultBalanceByFaucetId(walletB.page, nativeFaucet);

    await submitOneClickDeposit(
      setup.config,
      depositAddress,
      resolvedSourceHash,
      undefined,
      forwardQuote,
      fetcher
    ).catch(() => undefined);

    let settledForward: OneClickStatusResponse | undefined;
    await observedStage(
      observeForward,
      { key: 'bridge_finality', origin: 'provider', timeoutMs: SETTLE_TIMEOUT_MS, errorCode: 'bridge_failed' },
      async () => {
        await expect
          .poll(
            async () => {
              try {
                settledForward = await fetchOneClickStatus(
                  setup.config,
                  depositAddress,
                  undefined,
                  forwardQuote,
                  fetcher
                );
              } catch (error) {
                if (isTransientOneClickError(error)) return 'PENDING';
                throw error;
              }
              return settledForward.status === 'SUCCESS' ||
                settledForward.status === 'REFUNDED' ||
                settledForward.status === 'FAILED'
                ? settledForward.status
                : 'PENDING';
            },
            {
              timeout: SETTLE_TIMEOUT_MS,
              intervals: [10_000],
              message: `NEAR forward quote timed out after ${SETTLE_TIMEOUT_MS}ms`
            }
          )
          .not.toBe('PENDING');
        if (settledForward?.status === 'REFUNDED') {
          const matchedSource = matchesMainnetNearMidenSource(
            settledForward.swapDetails.originChainTxHashes,
            resolvedSourceHash,
            resolvedSourceNoteId
          );
          const safeRefundReason = sanitizedErrorCause(
            { message: String(settledForward.swapDetails.refundReason ?? 'unknown') },
            process.env
          );
          const refundHashes = extractRefundHashes(settledForward, resolvedSourceHash, resolvedSourceNoteId).map(
            hash => (/^(?:0x)?[0-9a-f]{64}$/i.test(hash) ? hash : sanitizedErrorCause({ message: hash }, process.env))
          );
          let refundBadgeError: BadgeEarnedSheetError | undefined;
          await walletB.triggerSync(true);
          const remainingRefundMs = testDeadline - Date.now();
          if (remainingRefundMs > 0) {
            await walletB
              .claimAllNotes(Math.min(Math.max(1, Math.floor(remainingRefundMs / 2)), MAX_CLAIM_CALL_MS))
              .catch((error: unknown) => {
                if (error instanceof BadgeEarnedSheetError) refundBadgeError = error;
              });
          }
          const refreshRefundMs = testDeadline - Date.now();
          if (refreshRefundMs > 0) {
            // refreshBalancesLanded runs pure JS store reads, so keep refreshing even after a stuck badge sheet.
            await walletB.refreshBalancesLanded(Math.max(1, Math.min(90_000, refreshRefundMs))).catch(error => {
              if (!refundBadgeError) throw error;
            });
          }
          const afterRefundBalance = await vaultBalanceByFaucetId(walletB.page, nativeFaucet);
          const refundDelta = afterRefundBalance > midenAfterForward ? afterRefundBalance - midenAfterForward : 0n;
          const sweepConfirmed = refundDelta > 0n;
          const statusLabel = sweepConfirmed
            ? 'FAIL (forward refunded and swept)'
            : 'FAIL (forward refunded, sweep unconfirmed)';
          writeNearSummary(
            {
              status: 'refunded',
              pair: 'Miden USDCX -> Arbitrum USDC -> Miden USDCX',
              sourceHash,
              sourceNoteId,
              sourceMatched: matchedSource,
              refundReason: safeRefundReason,
              refundedAmount:
                typeof settledForward.swapDetails.refundedAmount === 'string' &&
                /^\d+$/.test(settledForward.swapDetails.refundedAmount)
                  ? settledForward.swapDetails.refundedAmount
                  : null,
              refundHashes,
              sweepConfirmed,
              beforeRefundBalance: midenAfterForward.toString(),
              afterRefundBalance: afterRefundBalance.toString(),
              refundDelta: refundDelta.toString()
            },
            [
              '### Mainnet NEAR 1Click (USDCX <-> Arbitrum USDC)',
              `- Status: ${statusLabel}`,
              `- Source tx/note: ${sourceHash} / ${sourceNoteId} (matched=${matchedSource})`,
              `- Refund reason: ${safeRefundReason}`,
              `- Refund sweep: confirmed=${sweepConfirmed} (before=${midenAfterForward}, after=${afterRefundBalance}, delta=${refundDelta})`,
              `- Refund hashes: ${refundHashes.join(', ') || 'none'}`
            ]
          );
          wroteSummary = true;
          if (refundBadgeError) {
            throw new BadgeEarnedSheetError(
              `${refundBadgeError.message} (NEAR forward quote refunded, reason=${safeRefundReason}, ` +
                `sourceMatched=${matchedSource}, sweepConfirmed=${sweepConfirmed}, refundHashes=${refundHashes.join(',') || 'none'})`,
              { cause: refundBadgeError }
            );
          }
          throw new Error(
            `NEAR forward quote refunded (reason=${safeRefundReason}, ` +
              `sourceMatched=${matchedSource}, sweepConfirmed=${sweepConfirmed}, refundHashes=${refundHashes.join(',') || 'none'})`
          );
        }
        if (settledForward?.status === 'FAILED') {
          const safeFailReason = sanitizedErrorCause(
            { message: String(settledForward.swapDetails.refundReason ?? 'no reason') },
            process.env
          );
          throw new Error(`NEAR forward quote failed (${safeFailReason})`);
        }
      }
    );

    if (
      !settledForward ||
      !matchesMainnetNearMidenSource(settledForward.swapDetails.originChainTxHashes, sourceHash, sourceNoteId)
    ) {
      throw new Error('NEAR forward settlement did not correlate with source Miden tx hash or output note id');
    }
    const forwardDestHashes = settledForward.swapDetails.destinationChainTxHashes;
    const resolvedForwardEvmHash = forwardDestHashes[0]?.hash.toLowerCase();
    if (forwardDestHashes.length !== 1 || !resolvedForwardEvmHash || !isHash(resolvedForwardEvmHash)) {
      throw new Error('NEAR forward settlement missing unique Arbitrum destination tx hash');
    }
    forwardEvmHash = resolvedForwardEvmHash;
    const forwardReceipt = await publicClient.waitForTransactionReceipt({
      hash: resolvedForwardEvmHash,
      timeout: 180_000
    });
    const receivedUsdc = extractForwardErc20Received(
      forwardReceipt,
      resolvedForwardEvmHash,
      arbUsdc,
      evmAccount.address
    );
    expect(receivedUsdc, 'NEAR Arbitrum USDC received below quoted minimum').toBeGreaterThanOrEqual(
      BigInt(forwardQuote.quote.minAmountOut)
    );
    const evmAfterForward = await readMainnetEvmHolding(arbAsset, evmAccount.address);
    expect(
      evmAfterForward.balanceBaseUnits,
      'NEAR Arbitrum USDC balance did not increase by receipt payout'
    ).toBeGreaterThanOrEqual(evmBefore.balanceBaseUnits + receivedUsdc);
    observeForward(
      { outcome: 'usable_receipt', received: nightlyAmount({ symbol: 'USDC', decimals: 6 }, receivedUsdc) },
      { key: 'usable_receipt', origin: 'wallet_assertion', status: 'passed', ...forwardTiming() }
    );

    // Reverse leg: real wallet Deposit Address UI + viem ERC-20 transfer on Arbitrum.
    const reverseTiming = nightlyDuration();
    await openMainnetNearIntentsDeposit(walletB);
    const reverseQuote = await captureMainnetNearIntentsQuote(
      walletB,
      {
        chainId: arbAsset.blockchain,
        originAssetId: arbAsset.assetId,
        outputAssetId: nativeAsset.assetId,
        outputSymbol: nativeAsset.symbol,
        amount: fromBaseUnits(receivedUsdc, 6),
        refundAddress: evmAccount.address
      },
      {
        originAsset: arbAsset.assetId,
        destinationAsset: nativeAsset.assetId,
        amount: receivedUsdc,
        refundTo: evmAccount.address,
        recipient: guardianAddress
      }
    );
    const deposit = await readMainnetNearIntentsDeposit(walletB.page);
    if (
      deposit.hasMemo ||
      !reverseQuote.quote.depositAddress ||
      deposit.address.toLowerCase() !== reverseQuote.quote.depositAddress.toLowerCase() ||
      !reverseQuote.quoteRequest.deadline
    ) {
      throw new Error('NEAR reverse deposit page differs from wet quote');
    }
    assertOneClickQuoteBinding(
      {
        originAsset: arbAsset,
        destinationAsset: nativeAsset,
        amount: receivedUsdc.toString(),
        refundTo: evmAccount.address,
        recipient: guardianAddress,
        deadline: reverseQuote.quoteRequest.deadline,
        slippageTolerance: 100
      },
      reverseQuote,
      false,
      setup.config
    );
    assertOneClickFundingDeadline(reverseQuote.quoteRequest.deadline, reverseQuote.quote.deadline);
    const reverseMinOut = BigInt(reverseQuote.quote.minAmountOut);
    if (reverseMinOut <= 0n) {
      throw new Error(`NEAR reverse wet quote minAmountOut ${reverseMinOut} must be positive`);
    }
    const forwardInputUsd = tokenValueUsdMicro(planned.amount, 6, nativePrice, true);
    const reverseInputUsd = tokenValueUsdMicro(receivedUsdc, 6, tokenPrice, true);
    const maxInputUsd = forwardInputUsd > reverseInputUsd ? forwardInputUsd : reverseInputUsd;
    const reverseOutUsd = tokenValueUsdMicro(reverseMinOut, 6, nativePrice, false);
    const reverseSpread = maxInputUsd > reverseOutUsd ? maxInputUsd - reverseOutUsd : 0n;
    const reverseRefundFee = reverseQuote.quote.refundFee;
    const reverseWithdrawFee = reverseQuote.quote.withdrawFee ?? '0';
    if (
      !signedEconomics &&
      (typeof reverseRefundFee !== 'string' || !/^\d+$/.test(reverseRefundFee) || !/^\d+$/.test(reverseWithdrawFee))
    ) {
      throw new Error('Unsigned NEAR reverse quote is missing valid refundFee/withdrawFee');
    }
    const reverseLoss =
      reverseSpread +
      (signedEconomics
        ? signedMainnetNearFees(reverseQuote, tokenPrice, nativePrice)
        : tokenValueUsdMicro(BigInt(reverseRefundFee!), 6, tokenPrice, true) +
          tokenValueUsdMicro(BigInt(reverseWithdrawFee), 6, nativePrice, true)) +
      tokenValueUsdMicro(midenFeeBudget, 6, nativePrice, true) +
      tokenValueUsdMicro(evmBefore.gasReserveWei, 18, ethPrice, true);
    if (reverseLoss > MAINNET_LOOP_LOSS_CAP) {
      throw new Error(`NEAR reverse quote pushes worst-case loss to $${formatUnits(reverseLoss, 6)} above cap`);
    }

    reverseTxHash = await observedStage(
      observeReverse,
      { key: 'submission', origin: 'sdk_read', errorCode: 'submission_failed' },
      () =>
        walletClient.writeContract({
          address: arbUsdc,
          abi: erc20Abi,
          functionName: 'transfer',
          args: [getAddress(reverseQuote.quote.depositAddress!), receivedUsdc]
        })
    );
    const reverseReceipt = await publicClient.waitForTransactionReceipt({
      hash: reverseTxHash as `0x${string}`,
      timeout: 180_000
    });
    if (reverseReceipt.status !== 'success') {
      throw new Error(`NEAR reverse Arbitrum transfer ${reverseTxHash} reverted`);
    }
    observeReverse({ outcome: 'executed', offered: nightlyAmount({ symbol: 'USDC', decimals: 6 }, receivedUsdc) });

    let settledReverse: OneClickStatusResponse | undefined;
    await observedStage(
      observeReverse,
      { key: 'bridge_finality', origin: 'provider', timeoutMs: SETTLE_TIMEOUT_MS, errorCode: 'bridge_failed' },
      async () => {
        await expect
          .poll(
            async () => {
              try {
                settledReverse = await fetchOneClickStatus(
                  setup.config,
                  reverseQuote.quote.depositAddress!,
                  undefined,
                  reverseQuote,
                  fetcher
                );
              } catch (error) {
                if (isTransientOneClickError(error)) return 'PENDING';
                throw error;
              }
              return settledReverse.status === 'SUCCESS' ||
                settledReverse.status === 'FAILED' ||
                settledReverse.status === 'REFUNDED'
                ? settledReverse.status
                : 'PENDING';
            },
            {
              timeout: SETTLE_TIMEOUT_MS,
              intervals: [10_000],
              message: `NEAR reverse quote timed out after ${SETTLE_TIMEOUT_MS}ms`
            }
          )
          .not.toBe('PENDING');
        if (settledReverse?.status === 'FAILED' || settledReverse?.status === 'REFUNDED') {
          const safeReverseReason = sanitizedErrorCause(
            { message: String(settledReverse.swapDetails.refundReason ?? 'no reason') },
            process.env
          );
          throw new Error(`NEAR reverse transfer ended in ${settledReverse.status} (${safeReverseReason})`);
        }
      }
    );

    // Wait for the returned USDCX note on Miden and claim through the real wallet Claim UI.
    const reverseOriginHashes = settledReverse?.swapDetails.originChainTxHashes ?? [];
    if (
      reverseOriginHashes.length !== 1 ||
      reverseOriginHashes[0]?.hash.toLowerCase() !== reverseTxHash.toLowerCase()
    ) {
      throw new Error('NEAR reverse settlement did not match the Arbitrum ERC-20 transfer');
    }
    const reverseDestHashes = settledReverse?.swapDetails.destinationChainTxHashes ?? [];
    const resolvedReverseDestHash = reverseDestHashes[0]?.hash.toLowerCase();
    if (reverseDestHashes.length !== 1 || !resolvedReverseDestHash || !isHash(resolvedReverseDestHash)) {
      throw new Error('NEAR reverse settlement missing unique Miden destination tx hash');
    }
    reverseDestHash = resolvedReverseDestHash;
    let reverseNoteIds: string[] = [];
    let lastCandidateError: unknown;
    await expect
      .poll(
        async () => {
          try {
            const candidates = await readMainnetMidenOutputCandidates(
              resolvedReverseDestHash,
              guardianHex,
              fetch,
              true
            );
            reverseNoteIds = candidates.noteIds.map(id => id.toLowerCase());
            lastCandidateError = undefined;
            return reverseNoteIds.length;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!(error instanceof TransientIndexerError) && !/not found|missing|absent/i.test(message)) {
              throw error;
            }
            lastCandidateError = error;
            return 0;
          }
        },
        {
          timeout: 120_000,
          intervals: [5_000],
          message: `NEAR reverse destination ${reverseDestHash} produced no indexed Miden return note`
        }
      )
      .toBeGreaterThanOrEqual(1)
      .catch(error => {
        if (lastCandidateError) {
          const msg = lastCandidateError instanceof Error ? lastCandidateError.message : String(lastCandidateError);
          throw new Error(
            `NEAR reverse destination ${reverseDestHash} produced no indexed Miden return note (${msg})`,
            {
              cause: lastCandidateError
            }
          );
        }
        throw error;
      });

    const claimFeeBudget = BigInt(baseFee) * MIDEN_TX_FEE_MULTIPLE;
    const expectedReverseDelta = reverseMinOut > claimFeeBudget ? reverseMinOut - claimFeeBudget : 1n;
    const minExpectedAfter = midenAfterForward + expectedReverseDelta;
    await observedStage(
      observeReverse,
      { key: 'claim', origin: 'wallet_ui', timeoutMs: CLAIM_TIMEOUT_MS, errorCode: 'claim_unconfirmed' },
      async () => {
        const claimDeadline = Date.now() + CLAIM_TIMEOUT_MS;
        const readPendingState = () =>
          walletB.page.evaluate(async targetIds => {
            const storage = await new Promise<{ miden_sync_data?: { notes?: Array<{ id?: string }> } }>(resolve => {
              chrome.storage.local.get(['miden_sync_data'], items => resolve(items));
            });
            const notes = storage?.miden_sync_data?.notes ?? [];
            return {
              hasPending: notes.length > 0,
              hasReturn: notes.some(note => targetIds.includes(String(note.id ?? '').toLowerCase()))
            };
          }, reverseNoteIds);
        const hasCompletedConsume = async () =>
          (await readTransactionRows(walletB.page)).some(row => {
            if (row.type !== 'consume' || row.status !== TxStatus.Completed) return false;
            const ids = [...(row.noteIds ?? []), ...(row.noteId ? [row.noteId] : [])];
            return ids.some(id => reverseNoteIds.includes(id.toLowerCase()));
          });
        await expect
          .poll(
            async () => {
              await walletB.triggerSync(true);
              const beforeClaim = await readPendingState();
              const remainingMs = claimDeadline - Date.now();
              if (remainingMs > 0 && beforeClaim.hasReturn) {
                await walletB
                  .claimAllNotes(Math.min(Math.max(1, Math.floor(remainingMs / 2)), MAX_CLAIM_CALL_MS))
                  .catch((error: unknown) => {
                    if (error instanceof BadgeEarnedSheetError) throw error;
                  });
              }
              const refreshMs = claimDeadline - Date.now();
              if (refreshMs > 0) {
                await walletB.refreshBalancesLanded(Math.max(1, Math.min(90_000, refreshMs)));
              }
              const afterClaim = await readPendingState();
              const consumed = await hasCompletedConsume();
              const balance = await vaultBalanceByFaucetId(walletB.page, nativeFaucet);
              return consumed && !afterClaim.hasReturn && balance >= minExpectedAfter;
            },
            {
              timeout: CLAIM_TIMEOUT_MS,
              intervals: [10_000],
              message: `NEAR reverse return note(s) ${reverseNoteIds.join(',')} did not settle within ${CLAIM_TIMEOUT_MS}ms`
            }
          )
          .toBe(true);
      }
    );

    const midenAfter = await vaultBalanceByFaucetId(walletB.page, nativeFaucet);
    const observedReverseReceived = midenAfter > midenAfterForward ? midenAfter - midenAfterForward : 0n;
    expect(observedReverseReceived, 'NEAR reverse USDCX received below expected floor').toBeGreaterThanOrEqual(
      expectedReverseDelta
    );
    const evmAfter = await readMainnetEvmHolding(arbAsset, evmAccount.address);
    const lossUsdMicros = realizedMainnetLoopLoss([
      { identity: `miden:${nativeHex}`, decimals: 6, usdMicros: nativePrice, before: midenBefore, after: midenAfter },
      {
        identity: `evm:${ARBITRUM_CHAIN_ID}:${arbUsdc.toLowerCase()}`,
        decimals: 6,
        usdMicros: tokenPrice,
        before: evmBefore.balanceBaseUnits,
        after: evmAfter.balanceBaseUnits
      },
      {
        identity: `evm:${ARBITRUM_CHAIN_ID}:native`,
        decimals: 18,
        usdMicros: ethPrice,
        before: evmBefore.nativeBalanceWei,
        after: evmAfter.nativeBalanceWei
      }
    ]);
    expect(
      lossUsdMicros,
      `NEAR round-trip loss $${formatUnits(lossUsdMicros, 6)} exceeded $${formatUnits(MAINNET_LOOP_LOSS_CAP, 6)}`
    ).toBeLessThanOrEqual(MAINNET_LOOP_LOSS_CAP);

    observeReverse(
      {
        outcome: 'bridge_completion_asserted',
        received: nightlyAmount({ symbol: 'USDCx', decimals: 6 }, observedReverseReceived)
      },
      { key: 'usable_receipt', origin: 'wallet_assertion', status: 'passed', ...reverseTiming() }
    );

    writeNearSummary(
      {
        status: 'passed',
        pair: 'Miden USDCX -> Arbitrum USDC -> Miden USDCX',
        principal: planned.amount.toString(),
        sourceHash,
        sourceNoteId,
        forwardEvmHash,
        receivedUsdc: receivedUsdc.toString(),
        reverseTxHash,
        reverseDestHash,
        reverseNoteIds,
        observedReverseReceived: observedReverseReceived.toString(),
        lossUsdMicros: lossUsdMicros.toString(),
        lossCapUsdMicros: MAINNET_LOOP_LOSS_CAP.toString()
      },
      [
        '### Mainnet NEAR 1Click (USDCX <-> Arbitrum USDC)',
        '- Status: PASS',
        `- Principal: ${formatUnits(planned.amount, 6)} USDCX`,
        `- Forward fill (Arbitrum): ${forwardEvmHash} (received ${formatUnits(receivedUsdc, 6)} USDC)`,
        `- Reverse deposit (Arbitrum): ${reverseTxHash}`,
        `- Reverse return (Miden): ${reverseDestHash} (${formatUnits(observedReverseReceived, 6)} USDCX)`,
        `- Realized loss: $${formatUnits(lossUsdMicros, 6)} / $${formatUnits(MAINNET_LOOP_LOSS_CAP, 6)} cap`
      ]
    );
    wroteSummary = true;
  } catch (error) {
    if (!wroteSummary) {
      const reason = sanitizedErrorCause(error, process.env);
      writeNearSummary(
        {
          status: 'failed',
          pair: 'Miden USDCX -> Arbitrum USDC -> Miden USDCX',
          sourceHash: sourceHash ?? null,
          sourceNoteId: sourceNoteId ?? null,
          forwardEvmHash: forwardEvmHash ?? null,
          reverseTxHash: reverseTxHash ?? null,
          reverseDestHash: reverseDestHash ?? null,
          error: reason
        },
        [
          '### Mainnet NEAR 1Click (USDCX <-> Arbitrum USDC)',
          '- Status: FAIL',
          `- Source tx/note: ${sourceHash ?? 'none'} / ${sourceNoteId ?? 'none'}`,
          `- Forward fill / reverse deposit / return: ${forwardEvmHash ?? 'none'} / ${reverseTxHash ?? 'none'} / ${reverseDestHash ?? 'none'}`,
          `- Error: ${reason}`
        ]
      );
    }
    throw error;
  }
});
