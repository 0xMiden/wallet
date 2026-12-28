import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  isHash,
  type Address,
  type Hash,
  type Hex
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';

import { sanitizedErrorCause } from '../../../../scripts/mainnet-log-tail.mjs';
import { parseEpochTokenOutBaseUnits } from '../../../../src/lib/epoch/quote-output';
import { parseBridgeConfig } from '../../../../src/lib/remote-config/schema';
import { getEnvironmentConfig } from '../../config/environments';
import { expect, test } from '../../fixtures/two-wallets';
import {
  vaultBalanceByFaucetId,
  walletDiscoveredBaseFee,
  walletDiscoveredNativeFaucetId
} from '../../helpers/balance-truth';
import { reviewQueryParam, waitForReviewSubmitEnabled } from '../../helpers/bridge';
import { isOwnTransactionRow, readTransactionRows, TxStatus, waitForTransactionRow } from '../../helpers/history';
import { mainnetRpc } from '../../helpers/mainnet-bridge-sources';
import { epochReadOnlyProvider } from '../../helpers/mainnet-epoch-provider';
import {
  ensureErc20AllowanceSettled,
  validateEpochForwardWalletQuote,
  type EpochForwardQuoteExchange
} from '../../helpers/mainnet-epoch-ui';
import { extractForwardErc20Received } from '../../helpers/mainnet-erc20-receipt';
import { MAINNET_LOOP_LOSS_CAP, realizedMainnetLoopLoss } from '../../helpers/mainnet-loop-budget';
import { canonicalMainnetLoopFaucet } from '../../helpers/mainnet-loop-config';
import { readMainnetMidenBlock } from '../../helpers/mainnet-miden-read';
import { mainnetConfigSource } from '../../helpers/mainnet-one-click-config';
import { tokenValueUsdMicro } from '../../helpers/mainnet-one-click-plan';
import { fetchMainnetOneClickUsdPrices } from '../../helpers/mainnet-one-click-prices';
import { BadgeEarnedSheetError } from '../../helpers/wallet-page';
import { nightlyAmount, nightlyDuration, observeNightly, observedStage } from '../../reporting/nightly-observation';

type CounterpartySdk = typeof import('../../../../scripts/helpers/mainnet-epoch-counterparty-sdk');

const ARBITRUM_CHAIN_ID = 42161;
const ARBITRUM_MAX_TRANSFER_GAS = 1_000_000n;
const GAS_PRICE_HEADROOM = 2n;
const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
const ZERO_HASH: Hex = `0x${'0'.repeat(64)}`;
const SETTLE_TIMEOUT_MS = 8 * 60_000;
const CLAIM_TIMEOUT_MS = 6 * 60_000;
const MAX_CLAIM_CALL_MS = 240_000;
const MIDEN_TX_FEE_MULTIPLE = 30n;
const MIDEN_TX_COUNT = 4n;

test.use({ injectFeeFaucet: false });
test.describe.configure({ mode: 'serial', retries: 0 });
test.skip(process.env.E2E_NETWORK !== 'mainnet', 'mainnet Epoch Arbitrum loop');
test.skip(!process.env.E2E_MAINNET_EVM_KEY, 'E2E_MAINNET_EVM_KEY is unset');

function loadCounterpartySdk(): CounterpartySdk {
  return createRequire(join(process.cwd(), 'package.json'))(
    join(process.cwd(), 'node_modules/.cache/nightly-epoch-counterparty-sdk.cjs')
  );
}

function isTransientPollError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /timed out|timeout|ECONNRESET|ETIMEDOUT|fetch failed|\b(?:429|502|503|504)\b/i.test(message);
}

async function readArbitrumHolding(
  publicClient: ReturnType<typeof createPublicClient>,
  usdc: Address,
  account: Address
): Promise<{ balanceBaseUnits: bigint; nativeBalanceWei: bigint; gasReserveWei: bigint }> {
  const [balanceBaseUnits, nativeBalanceWei, gasPriceWei, decimals] = await Promise.all([
    publicClient.readContract({ address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
    publicClient.getBalance({ address: account }),
    publicClient.getGasPrice(),
    publicClient.readContract({ address: usdc, abi: erc20Abi, functionName: 'decimals' })
  ]);
  if (decimals !== 6) {
    throw new Error(`Expected Arbitrum USDC decimals to be 6, got ${decimals}`);
  }
  return {
    balanceBaseUnits,
    nativeBalanceWei,
    gasReserveWei: ARBITRUM_MAX_TRANSFER_GAS * gasPriceWei * GAS_PRICE_HEADROOM
  };
}

function writeEpochSummary(summary: Record<string, unknown>, lines: string[]): void {
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/mainnet-epoch-summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync('test-results/mainnet-epoch-summary.md', `${lines.join('\n')}\n`);
}

test('Guardian bridges USDCX to Arbitrum USDC and back via Epoch', async ({ walletB }, info) => {
  test.setTimeout(1_800_000);
  const keyPair = process.env.E2E_MAINNET_GUARDIAN_KEY_PAIR?.trim();
  const rawEvmKey = (process.env.E2E_MAINNET_EVM_KEY?.trim() ?? '').replace(/^0x/, '');
  if (!keyPair || !/^[0-9a-f]{64}$/i.test(rawEvmKey)) {
    throw new Error('E2E_MAINNET_GUARDIAN_KEY_PAIR and valid E2E_MAINNET_EVM_KEY are required');
  }

  const observeForward = observeNightly(info, {
    key: 'epoch-forward',
    kind: 'bridge',
    surface: 'wallet_ui',
    provider: 'Epoch',
    sourceNetwork: 'Miden',
    destinationNetwork: 'Arbitrum'
  });
  const observeReverse = observeNightly(info, {
    key: 'epoch-reverse',
    kind: 'bridge',
    surface: 'wallet_ui_and_helper',
    provider: 'Epoch',
    sourceNetwork: 'Arbitrum',
    destinationNetwork: 'Miden'
  });

  const evmAccount = privateKeyToAccount(`0x${rawEvmKey}`);
  const publicClient = createPublicClient({
    chain: arbitrum,
    transport: http(mainnetRpc(ARBITRUM_CHAIN_ID), { retryCount: 2 })
  });
  const walletClient = createWalletClient({
    account: evmAccount,
    chain: arbitrum,
    transport: http(mainnetRpc(ARBITRUM_CHAIN_ID), { retryCount: 0 })
  });

  let forwardNonce: string | undefined;
  let forwardFillHash: Hash | undefined;
  let reverseApproveHash: Hash | undefined;
  let reverseNonce: string | undefined;
  let returnNoteId: string | undefined;
  try {
    await walletB.recoverGuardianFromHotKey(keyPair);
    await walletB.triggerSync(true);
    await walletB.claimAllNotes(MAX_CLAIM_CALL_MS);
    await walletB.refreshBalancesLanded(90_000);

    const guardianAddress = await walletB.getAccountAddress();
    const guardianHex = canonicalMainnetLoopFaucet(guardianAddress);
    const configRes = await fetch(mainnetConfigSource(), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(30_000)
    });
    if (!configRes.ok) throw new Error(`Epoch wallet config unavailable (${configRes.status})`);
    const document = parseBridgeConfig(await configRes.json(), 'mainnet');
    const allocatorUrl = document?.['bridge-providers'].epoch?.allocatorUrl;
    const arbChain = Object.values(document?.supportedEvmChains ?? {}).find(c => c.chainId === ARBITRUM_CHAIN_ID);
    const epochBridge = arbChain?.bridges.epoch;
    const arbTokenConfig = epochBridge?.tokens.USDC;
    if (
      !document ||
      !allocatorUrl ||
      !epochBridge?.depositEnabled ||
      !epochBridge.withdrawalEnabled ||
      arbTokenConfig?.midenSymbol !== 'USDCX'
    ) {
      throw new Error('Published mainnet config does not enable Epoch USDCX <-> Arbitrum USDC');
    }

    const nativeFaucet = await walletDiscoveredNativeFaucetId(walletB.page);
    const baseFee = await walletDiscoveredBaseFee(walletB.page);
    if (!nativeFaucet || baseFee === null || baseFee < 1) throw new Error('Missing native fee asset or base fee');
    const nativeHex = canonicalMainnetLoopFaucet(nativeFaucet);
    const arbUsdc = getAddress(arbTokenConfig.contractAddress);
    const prices = await fetchMainnetOneClickUsdPrices(['usd-coin', 'ethereum']);
    const stablePrice = prices.usdMicrosById['usd-coin'];
    const ethPrice = prices.usdMicrosById.ethereum;
    if (!stablePrice || !ethPrice) throw new Error('Missing USD prices for Epoch reserve checks');

    const midenBefore = await vaultBalanceByFaucetId(walletB.page, nativeFaucet);
    const evmBefore = await readArbitrumHolding(publicClient, arbUsdc, evmAccount.address);
    const midenFeeBudget = BigInt(baseFee) * MIDEN_TX_FEE_MULTIPLE * MIDEN_TX_COUNT;
    const evmGasFloor = evmBefore.gasReserveWei * 5n;
    if (evmBefore.nativeBalanceWei < evmGasFloor) {
      throw new Error(`Arbitrum ETH ${evmBefore.nativeBalanceWei} is below gas floor ${evmGasFloor}`);
    }

    const readOnly = epochReadOnlyProvider(allocatorUrl, ARBITRUM_CHAIN_ID, evmAccount.address);
    const forwardProvider = epochReadOnlyProvider(
      allocatorUrl,
      readOnly.sdk.MIDEN_VIRTUAL_CHAIN_ID,
      evmAccount.address
    );
    const [currentBlock, collateral] = await Promise.all([
      readMainnetMidenBlock(getEnvironmentConfig().rpcUrl),
      readOnly.sdk.getMidenCollateralConfig(forwardProvider.config)
    ]);
    const reclaimHeight = currentBlock + collateral.minReclaimBlocks + collateral.recallBufferBlocks;
    if (!Number.isSafeInteger(reclaimHeight) || reclaimHeight <= 0 || reclaimHeight > 0xffff_ffff) {
      throw new Error(`Invalid Epoch reclaim height ${reclaimHeight}`);
    }
    let principal: bigint | undefined;
    let forwardMinOut: bigint | undefined;
    let lastQuoteError: string | undefined;
    for (const usdMicros of [1_000_000n, 2_000_000n, 5_000_000n]) {
      const candidate = (usdMicros * 1_000_000n + stablePrice - 1n) / stablePrice;
      if (midenBefore < candidate + midenFeeBudget) {
        lastQuoteError = `Guardian USDCX ${midenBefore} below candidate ${candidate} + fee reserve ${midenFeeBudget}`;
        continue;
      }
      const task = readOnly.sdk.getTaskData({
        taskType: readOnly.sdk.TaskType.GetTokenOut,
        intentData: {
          isNative: false,
          depositTokenAddress: ZERO_ADDRESS,
          tokenInAmount: candidate.toString(),
          outputTokenAddress: arbUsdc,
          minTokenOut: '0',
          destinationChainId: String(ARBITRUM_CHAIN_ID),
          protocolHashIdentifier: ZERO_HASH,
          recipient: evmAccount.address
        },
        extraDataTypestring: `uint256 midenReclaimHeight,${readOnly.sdk.MIDEN_TO_EVM_EXTRA_TYPESTRING}`,
        extraData: {
          midenSourceAccount: guardianHex,
          midenFaucetId: nativeHex,
          midenNoteType: 'P2IDE',
          midenNoteId: '',
          midenReclaimHeight: String(reclaimHeight)
        }
      });
      let quote: Awaited<ReturnType<typeof readOnly.sdk.getIntentQuote>>;
      try {
        quote = await readOnly.sdk.getIntentQuote(forwardProvider.config, {
          ...task,
          sponsorAddress: evmAccount.address,
          isNative: false
        });
      } catch (error) {
        lastQuoteError = `Forward quote error for ${candidate}: ${sanitizedErrorCause(error, process.env)}`;
        continue;
      }
      const quotedForwardOut = quote?.success ? parseEpochTokenOutBaseUnits(quote.tokenOut, 6) : null;
      const quotedForwardIn = quote?.success ? parseEpochTokenOutBaseUnits(quote.tokenIn, 6) : null;
      if (!quote?.success || quotedForwardIn !== candidate || quotedForwardOut === null || quotedForwardOut <= 0n) {
        lastQuoteError = `Forward quote unusable for ${candidate}: success=${String(quote?.success)} tokenOut=${String(quote?.tokenOut ?? '')}`;
        continue;
      }
      const reversePreflightTask = readOnly.sdk.getTaskData({
        taskType: readOnly.sdk.TaskType.GetTokenOut,
        intentData: {
          isNative: false,
          depositTokenAddress: arbUsdc,
          tokenInAmount: quotedForwardOut.toString(),
          outputTokenAddress: ZERO_ADDRESS,
          minTokenOut: '0',
          destinationChainId: String(readOnly.sdk.MIDEN_VIRTUAL_CHAIN_ID),
          protocolHashIdentifier: ZERO_HASH,
          recipient: evmAccount.address
        },
        extraDataTypestring: readOnly.sdk.EVM_TO_MIDEN_EXTRA_TYPESTRING,
        extraData: { midenRecipientAccount: guardianHex, midenFaucetId: nativeHex }
      });
      let reversePreflight: Awaited<ReturnType<typeof readOnly.sdk.getIntentQuote>>;
      try {
        reversePreflight = await readOnly.sdk.getIntentQuote(readOnly.config, {
          ...reversePreflightTask,
          sponsorAddress: evmAccount.address,
          isNative: false
        });
      } catch (error) {
        lastQuoteError = `Reverse quote error for ${quotedForwardOut}: ${sanitizedErrorCause(error, process.env)}`;
        continue;
      }
      const quotedReverseOut = reversePreflight?.success
        ? parseEpochTokenOutBaseUnits(reversePreflight.tokenOut, 6)
        : null;
      const quotedReverseIn = reversePreflight?.success
        ? parseEpochTokenOutBaseUnits(reversePreflight.tokenIn, 6)
        : null;
      if (
        !reversePreflight?.success ||
        quotedReverseOut === null ||
        quotedReverseOut <= 0n ||
        quotedReverseIn !== quotedForwardOut
      ) {
        lastQuoteError = `Reverse quote unusable for ${quotedForwardOut}: success=${String(reversePreflight?.success)} tokenIn=${String(reversePreflight?.tokenIn ?? '')} tokenOut=${String(reversePreflight?.tokenOut ?? '')}`;
        continue;
      }
      const candidateUsd = tokenValueUsdMicro(candidate, 6, stablePrice, true);
      const reverseOutUsd = tokenValueUsdMicro(quotedReverseOut, 6, stablePrice, false);
      const worstCaseLoss =
        (candidateUsd > reverseOutUsd ? candidateUsd - reverseOutUsd : 0n) +
        tokenValueUsdMicro(midenFeeBudget, 6, stablePrice, true) +
        tokenValueUsdMicro(evmGasFloor, 18, ethPrice, true);
      if (worstCaseLoss <= MAINNET_LOOP_LOSS_CAP) {
        principal = candidate;
        forwardMinOut = quotedForwardOut;
        break;
      }
      lastQuoteError = `Combined worst-case loss $${formatUnits(worstCaseLoss, 6)} exceeds cap for ${candidate}`;
    }
    if (!principal || !forwardMinOut) {
      throw new Error(
        `No funded Epoch USDCX <-> Arbitrum USDC quote fits $${formatUnits(MAINNET_LOOP_LOSS_CAP, 6)} cap` +
          (lastQuoteError ? ` (${lastQuoteError})` : '')
      );
    }

    // Route.tsx replaces bridge-route-fast with Circle USDCx on #/send for Arbitrum; navigate to the explicit Epoch review URL.
    const forwardTiming = nightlyDuration();
    const beforeRows = new Set(
      (await readTransactionRows(walletB.page))
        .filter(row => row.type === 'bridged-send' && isOwnTransactionRow(row))
        .map(row => row.id)
    );
    const reviewParams = new URLSearchParams({
      amount: formatUnits(principal, 6),
      to: evmAccount.address,
      tokenId: nativeFaucet,
      network: 'arbitrum',
      route: 'epoch'
    });
    const expectedQuoteEndpoint = `${allocatorUrl.replace(/\/+$/, '')}/checkIfDepositNeeded`.toLowerCase();
    let requestSeq = 0;
    let latestQuoteSeq = 0;
    const requestSeqs = new WeakMap<import('@playwright/test').Request, number>();
    let latestQuote: { ready: Promise<EpochForwardQuoteExchange> } | undefined;
    const isQuoteRequest = (request: import('@playwright/test').Request): boolean => {
      if (request.method() !== 'POST') return false;
      try {
        const parsedUrl = new URL(request.url());
        return `${parsedUrl.origin}${parsedUrl.pathname}`.toLowerCase() === expectedQuoteEndpoint;
      } catch {
        return false;
      }
    };
    const onQuoteRequest = (request: import('@playwright/test').Request) => {
      if (!isQuoteRequest(request)) return;
      requestSeq += 1;
      requestSeqs.set(request, requestSeq);
    };
    const onQuoteResponse = (response: import('@playwright/test').Response) => {
      const request = response.request();
      if (!isQuoteRequest(request)) return;
      const seq = requestSeqs.get(request);
      if (seq === undefined || seq < latestQuoteSeq) return;
      latestQuoteSeq = seq;
      let requestBody: unknown = null;
      try {
        requestBody = request.postDataJSON();
      } catch {
        requestBody = null;
      }
      latestQuote = {
        ready: response
          .json()
          .then(body => ({
            ok: response.ok(),
            status: response.status(),
            requestBody,
            body: body && typeof body === 'object' ? (body as Record<string, unknown>) : null
          }))
          .catch(() => ({ ok: response.ok(), status: response.status(), requestBody, body: null }))
      };
    };
    walletB.page.on('request', onQuoteRequest);
    walletB.page.on('response', onQuoteResponse);
    let reviewedForwardFloor: bigint;
    try {
      await walletB.page.goto(`chrome-extension://${walletB.extensionId}/fullpage.html#/send/review?${reviewParams}`);
      expect(reviewQueryParam(walletB.page.url(), 'network')).toBe('arbitrum');
      expect(reviewQueryParam(walletB.page.url(), 'route')).toBe('epoch');
      await waitForReviewSubmitEnabled(walletB.page, 120_000);
      if (!latestQuote) {
        throw new Error('Epoch wallet review did not capture a POST /checkIfDepositNeeded quote response');
      }
      const capturedQuote = latestQuote;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const walletQuote = await Promise.race([
        capturedQuote.ready,
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error('Timed out reading Epoch /checkIfDepositNeeded JSON')),
            10_000
          );
        })
      ]).finally(() => {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      });
      reviewedForwardFloor = validateEpochForwardWalletQuote(walletQuote, principal, forwardMinOut);
    } finally {
      walletB.page.off('request', onQuoteRequest);
      walletB.page.off('response', onQuoteResponse);
    }
    await observedStage(
      observeForward,
      { key: 'submission', origin: 'wallet_ui', errorCode: 'submission_failed' },
      async () => {
        await walletB.page.getByTestId('send-review-submit').click({ timeout: 30_000 });
        await walletB.page.waitForURL(/generating-transaction/, { timeout: 180_000 });
      }
    );
    observeForward({ outcome: 'executed', offered: nightlyAmount({ symbol: 'USDCx', decimals: 6 }, principal) });

    let forwardRowId: string | undefined;
    await expect
      .poll(
        async () => {
          const fresh = (await readTransactionRows(walletB.page)).filter(
            row => row.type === 'bridged-send' && isOwnTransactionRow(row) && !beforeRows.has(row.id)
          );
          if (fresh.length > 1) throw new Error(`Ambiguous Epoch bridged-send rows (${fresh.length})`);
          forwardRowId = fresh[0]?.id;
          return forwardRowId ?? '';
        },
        { timeout: 120_000, message: 'Epoch forward bridged-send row did not appear' }
      )
      .not.toBe('');

    const completedForward = await waitForTransactionRow(
      walletB.page,
      forwardRowId!,
      row =>
        row?.status === TxStatus.Failed ||
        row?.extraInputs?.epochStatus === 'failed' ||
        (row?.status === TxStatus.Completed &&
          ((typeof row?.extraInputs?.intentNonce === 'string' && row.extraInputs.intentNonce.length > 0) ||
            (typeof row?.extraInputs?.intentNonce === 'number' && Number.isFinite(row.extraInputs.intentNonce)))),
      { what: 'Epoch forward bridged-send transaction and persisted intentNonce', timeoutMs: 300_000 }
    );
    if (completedForward.status === TxStatus.Failed || completedForward.extraInputs?.epochStatus === 'failed') {
      throw new Error(
        `Epoch forward failed (status=${completedForward.status}, epochStatus=${String(completedForward.extraInputs?.epochStatus ?? 'none')}, error=${completedForward.error ?? 'none'})`
      );
    }
    const resolvedForwardNonce = String(completedForward.extraInputs?.intentNonce ?? '');
    if (!resolvedForwardNonce) {
      throw new Error('Could not determine persisted Epoch forward intentNonce to track Arbitrum delivery');
    }
    forwardNonce = resolvedForwardNonce;
    await walletB.refreshBalancesLanded(90_000);
    const midenAfterForward = await vaultBalanceByFaucetId(walletB.page, nativeFaucet);

    let localForwardFillHash: Hash | undefined;
    await observedStage(
      observeForward,
      { key: 'bridge_finality', origin: 'provider', timeoutMs: SETTLE_TIMEOUT_MS, errorCode: 'bridge_failed' },
      () =>
        expect
          .poll(
            async () => {
              let status: Awaited<ReturnType<typeof readOnly.sdk.getIntentStatus>>;
              try {
                status = await readOnly.sdk.getIntentStatus(
                  forwardProvider.config,
                  evmAccount.address,
                  resolvedForwardNonce
                );
              } catch (error) {
                if (isTransientPollError(error)) return '';
                throw error;
              }
              if (!Array.isArray(status)) return '';
              const failed = status.find(
                entry =>
                  entry.chainId === ARBITRUM_CHAIN_ID &&
                  ['failed', 'error', 'reverted', 'refunded'].includes(String(entry.status ?? '').toLowerCase())
              );
              if (failed) {
                throw new Error(`Epoch forward intent ended in status ${String(failed.status)}`);
              }
              const legs = status.filter(
                entry =>
                  entry.chainId === ARBITRUM_CHAIN_ID &&
                  ['success', 'completed'].includes(String(entry.status ?? '').toLowerCase()) &&
                  typeof entry.transactionHash === 'string' &&
                  isHash(entry.transactionHash)
              );
              const hashes = [...new Set(legs.map(entry => String(entry.transactionHash).toLowerCase()))];
              if (hashes.length > 1) {
                throw new Error(`Ambiguous Epoch forward fill hashes: ${hashes.length}`);
              }
              localForwardFillHash = hashes[0] as Hash | undefined;
              return localForwardFillHash ?? '';
            },
            { timeout: SETTLE_TIMEOUT_MS, intervals: [5_000, 10_000, 15_000] }
          )
          .not.toBe('')
    );
    forwardFillHash = localForwardFillHash;

    const forwardReceipt = await publicClient.waitForTransactionReceipt({
      hash: forwardFillHash!,
      confirmations: 3,
      timeout: 180_000
    });
    const receivedUsdc = extractForwardErc20Received(forwardReceipt, forwardFillHash!, arbUsdc, evmAccount.address);
    expect(receivedUsdc, 'Epoch Arbitrum USDC received below reviewed minimum').toBeGreaterThanOrEqual(
      reviewedForwardFloor
    );
    const evmAfterForward = await readArbitrumHolding(publicClient, arbUsdc, evmAccount.address);
    expect(
      evmAfterForward.balanceBaseUnits,
      'Epoch Arbitrum USDC balance did not increase by receipt payout'
    ).toBeGreaterThanOrEqual(evmBefore.balanceBaseUnits + receivedUsdc);
    observeForward(
      { outcome: 'usable_receipt', received: nightlyAmount({ symbol: 'USDC', decimals: 6 }, receivedUsdc) },
      { key: 'usable_receipt', origin: 'wallet_assertion', status: 'passed', ...forwardTiming() }
    );

    // Reverse leg: external Arbitrum -> Miden counterparty execution via EpochIntentSDK + viem directly.
    const reverseTiming = nightlyDuration();
    const sdkMod = loadCounterpartySdk();
    const sdk = new sdkMod.EpochIntentSDK({ apiBaseUrl: allocatorUrl, walletClient });
    const baseReverseTask = (minTokenOut: string) =>
      sdk.getTaskData({
        taskType: sdkMod.TaskType.GetTokenOut,
        intentData: {
          isNative: false,
          depositTokenAddress: arbUsdc,
          tokenInAmount: receivedUsdc.toString(),
          outputTokenAddress: ZERO_ADDRESS,
          minTokenOut,
          destinationChainId: String(sdkMod.MIDEN_VIRTUAL_CHAIN_ID),
          protocolHashIdentifier: ZERO_HASH,
          recipient: evmAccount.address
        },
        extraDataTypestring: sdkMod.EVM_TO_MIDEN_EXTRA_TYPESTRING,
        extraData: { midenRecipientAccount: guardianHex, midenFaucetId: nativeHex }
      });
    const discoveryTask = await baseReverseTask('0');
    const discoveryQuote = await sdk.getIntentQuote({
      sponsorAddress: evmAccount.address,
      taskTypeString: discoveryTask.taskTypeString,
      intentData: discoveryTask.intentData,
      isNative: false
    });
    const reverseMinOut = discoveryQuote.success ? parseEpochTokenOutBaseUnits(discoveryQuote.tokenOut, 6) : null;
    if (!discoveryQuote.success || reverseMinOut === null || reverseMinOut <= 0n) {
      throw new Error(`Epoch reverse discovery quote failed for ${receivedUsdc} Arbitrum USDC`);
    }
    const reverseTask = await baseReverseTask(reverseMinOut.toString());
    const reverseQuote = await sdk.getIntentQuote({
      sponsorAddress: evmAccount.address,
      taskTypeString: reverseTask.taskTypeString,
      intentData: reverseTask.intentData,
      isNative: false
    });
    const reverseQuoteIn = reverseQuote.success ? parseEpochTokenOutBaseUnits(reverseQuote.tokenIn, 6) : null;
    const reverseQuoteOut = reverseQuote.success ? parseEpochTokenOutBaseUnits(reverseQuote.tokenOut, 6) : null;
    if (
      !reverseQuote.success ||
      reverseQuote.resourceLockRequired !== true ||
      reverseQuoteIn !== receivedUsdc ||
      reverseQuoteOut === null ||
      reverseQuoteOut < reverseMinOut
    ) {
      throw new Error(
        'Epoch reverse quote failed, omitted resourceLockRequired, drifted from received Arbitrum USDC, or fell below reverse minimum'
      );
    }
    const reverseInput = principal > receivedUsdc ? principal : receivedUsdc;
    const reversePrincipalUsd = tokenValueUsdMicro(reverseInput, 6, stablePrice, true);
    const reverseDiscoveredUsd = tokenValueUsdMicro(reverseMinOut, 6, stablePrice, false);
    const reverseWorstCaseLoss =
      (reversePrincipalUsd > reverseDiscoveredUsd ? reversePrincipalUsd - reverseDiscoveredUsd : 0n) +
      tokenValueUsdMicro(midenFeeBudget, 6, stablePrice, true) +
      tokenValueUsdMicro(evmGasFloor, 18, ethPrice, true);
    if (reverseWorstCaseLoss > MAINNET_LOOP_LOSS_CAP) {
      throw new Error(
        `Epoch round-trip worst-case loss $${formatUnits(reverseWorstCaseLoss, 6)} exceeds $${formatUnits(MAINNET_LOOP_LOSS_CAP, 6)}`
      );
    }

    // Approve only after quote and loss-cap guards pass. Settling here reduces stale-RPC races
    // before solveIntent, though epoch-intents-sdk@2.3.0 still does one unpinned allowance read.
    await observedStage(
      observeReverse,
      { key: 'approval', origin: 'sdk_read', errorCode: 'execution_failed' },
      async () => {
        const compactAddress = await readOnly.sdk.resolveCompactAddress(readOnly.config, ARBITRUM_CHAIN_ID);
        await ensureErc20AllowanceSettled({
          publicClient,
          walletClient,
          account: evmAccount,
          chain: arbitrum,
          token: arbUsdc,
          spender: compactAddress,
          requiredAmount: receivedUsdc,
          onApproveSubmitted: hash => {
            reverseApproveHash = hash;
          }
        });
      }
    );

    const solveResult = await observedStage(
      observeReverse,
      { key: 'submission', origin: 'sdk_read', errorCode: 'submission_failed' },
      () =>
        sdk.solveIntent({
          isNative: false,
          sponsorAddress: evmAccount.address,
          taskTypeString: reverseTask.taskTypeString,
          intentData: reverseTask.intentData,
          quoteResult: reverseQuote,
          collateralType: sdkMod.CollateralType.EVM
        })
    );
    reverseNonce = String(
      solveResult?.nonce ??
        solveResult?.submittedIntentData?.nonce ??
        solveResult?.intentRequestData?.compact?.nonce ??
        ''
    );
    if (!/^\d+$/.test(reverseNonce)) {
      throw new Error('Epoch reverse solveIntent did not return an intent nonce');
    }
    observeReverse({ outcome: 'executed', offered: nightlyAmount({ symbol: 'USDC', decimals: 6 }, receivedUsdc) });

    let localReturnNoteId: string | undefined;
    await observedStage(
      observeReverse,
      { key: 'bridge_finality', origin: 'provider', timeoutMs: SETTLE_TIMEOUT_MS, errorCode: 'bridge_failed' },
      () =>
        expect
          .poll(
            async () => {
              let status: Awaited<ReturnType<typeof sdk.getIntentStatus>>;
              try {
                status = await sdk.getIntentStatus(evmAccount.address, reverseNonce!);
              } catch (error) {
                if (isTransientPollError(error)) return '';
                throw error;
              }
              if (!Array.isArray(status)) return '';
              const failed = status.find(
                entry =>
                  entry.chainId === sdkMod.MIDEN_VIRTUAL_CHAIN_ID &&
                  ['failed', 'error', 'reverted', 'refunded'].includes(String(entry.status ?? '').toLowerCase())
              );
              if (failed) {
                throw new Error(`Epoch reverse intent ended in status ${String(failed.status)}`);
              }
              const legs = status.filter(
                entry =>
                  entry.chainId === sdkMod.MIDEN_VIRTUAL_CHAIN_ID &&
                  ['success', 'completed'].includes(String(entry.status ?? '').toLowerCase()) &&
                  typeof Reflect.get(entry, 'midenNoteId') === 'string' &&
                  isHash(String(Reflect.get(entry, 'midenNoteId')))
              );
              const noteIds = [...new Set(legs.map(entry => String(Reflect.get(entry, 'midenNoteId')).toLowerCase()))];
              if (noteIds.length > 1) {
                throw new Error(`Ambiguous Epoch reverse return notes: ${noteIds.length}`);
              }
              localReturnNoteId = noteIds[0];
              return localReturnNoteId ?? '';
            },
            { timeout: SETTLE_TIMEOUT_MS, intervals: [5_000, 10_000, 15_000] }
          )
          .not.toBe('')
    );
    returnNoteId = localReturnNoteId;

    // Wait for the returned USDCX note to arrive on Miden, then claim it through the real wallet Claim UI.
    const normalizedReturnNoteId = returnNoteId!.toLowerCase();
    const claimFeeBudget = BigInt(baseFee) * MIDEN_TX_FEE_MULTIPLE;
    const expectedReverseDelta = reverseMinOut > claimFeeBudget ? reverseMinOut - claimFeeBudget : 1n;
    const minExpectedAfter = midenAfterForward + expectedReverseDelta;
    await observedStage(
      observeReverse,
      { key: 'claim', origin: 'wallet_ui', timeoutMs: CLAIM_TIMEOUT_MS, errorCode: 'claim_unconfirmed' },
      async () => {
        const readPendingState = () =>
          walletB.page.evaluate(async id => {
            const storage = await new Promise<{ miden_sync_data?: { notes?: Array<{ id?: string }> } }>(resolve => {
              chrome.storage.local.get(['miden_sync_data'], items => resolve(items));
            });
            const notes = storage?.miden_sync_data?.notes ?? [];
            return {
              hasPending: notes.length > 0,
              hasReturn: notes.some(note => String(note.id ?? '').toLowerCase() === id)
            };
          }, normalizedReturnNoteId);
        const hasCompletedConsume = async () =>
          (await readTransactionRows(walletB.page)).some(row => {
            if (row.type !== 'consume' || row.status !== TxStatus.Completed) return false;
            const ids = [...(row.noteIds ?? []), ...(row.noteId ? [row.noteId] : [])];
            return ids.some(id => id.toLowerCase() === normalizedReturnNoteId);
          });
        const claimDeadline = Date.now() + CLAIM_TIMEOUT_MS;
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
              message: `Epoch return note ${returnNoteId} did not settle into Guardian vault within ${CLAIM_TIMEOUT_MS}ms`
            }
          )
          .toBe(true);
      }
    );

    await walletB.refreshBalancesLanded(90_000);
    const midenAfter = await vaultBalanceByFaucetId(walletB.page, nativeFaucet);
    const observedReverseReceived = midenAfter > midenAfterForward ? midenAfter - midenAfterForward : 0n;
    expect(observedReverseReceived, 'Epoch reverse USDCX received below expected floor').toBeGreaterThanOrEqual(
      expectedReverseDelta
    );
    const evmAfter = await readArbitrumHolding(publicClient, arbUsdc, evmAccount.address);
    const lossUsdMicros = realizedMainnetLoopLoss([
      { identity: `miden:${nativeHex}`, decimals: 6, usdMicros: stablePrice, before: midenBefore, after: midenAfter },
      {
        identity: `evm:${ARBITRUM_CHAIN_ID}:${arbUsdc.toLowerCase()}`,
        decimals: 6,
        usdMicros: stablePrice,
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
      `Epoch round-trip loss $${formatUnits(lossUsdMicros, 6)} exceeded $${formatUnits(MAINNET_LOOP_LOSS_CAP, 6)}`
    ).toBeLessThanOrEqual(MAINNET_LOOP_LOSS_CAP);

    observeReverse(
      {
        outcome: 'bridge_completion_asserted',
        received: nightlyAmount({ symbol: 'USDCx', decimals: 6 }, observedReverseReceived)
      },
      { key: 'usable_receipt', origin: 'wallet_assertion', status: 'passed', ...reverseTiming() }
    );

    writeEpochSummary(
      {
        status: 'passed',
        pair: 'Miden USDCX -> Arbitrum USDC -> Miden USDCX',
        principal: principal.toString(),
        forwardNonce,
        forwardFillHash,
        receivedUsdc: receivedUsdc.toString(),
        reverseApproveHash: reverseApproveHash ?? null,
        reverseNonce,
        returnNoteId,
        observedReverseReceived: observedReverseReceived.toString(),
        lossUsdMicros: lossUsdMicros.toString(),
        lossCapUsdMicros: MAINNET_LOOP_LOSS_CAP.toString()
      },
      [
        '### Mainnet Epoch Intents (USDCX <-> Arbitrum USDC)',
        '- Status: PASS',
        `- Principal: ${formatUnits(principal, 6)} USDCX`,
        `- Forward fill (Arbitrum): ${forwardFillHash} (received ${formatUnits(receivedUsdc, 6)} USDC)`,
        `- Reverse approve (Arbitrum): ${reverseApproveHash ?? 'skipped'}`,
        `- Reverse return note (Miden): ${returnNoteId}`,
        `- Realized loss: $${formatUnits(lossUsdMicros, 6)} / $${formatUnits(MAINNET_LOOP_LOSS_CAP, 6)} cap`
      ]
    );
  } catch (error) {
    const reason = sanitizedErrorCause(error, process.env);
    writeEpochSummary(
      {
        status: 'failed',
        pair: 'Miden USDCX -> Arbitrum USDC -> Miden USDCX',
        forwardNonce: forwardNonce ?? null,
        forwardFillHash: forwardFillHash ?? null,
        reverseApproveHash: reverseApproveHash ?? null,
        reverseNonce: reverseNonce ?? null,
        returnNoteId: returnNoteId ?? null,
        error: reason
      },
      [
        '### Mainnet Epoch Intents (USDCX <-> Arbitrum USDC)',
        '- Status: FAIL',
        `- Forward nonce/fill: ${forwardNonce ?? 'none'} / ${forwardFillHash ?? 'none'}`,
        `- Reverse approve/nonce/note: ${reverseApproveHash ?? 'none'} / ${reverseNonce ?? 'none'} / ${returnNoteId ?? 'none'}`,
        `- Error: ${reason}`
      ]
    );
    throw error;
  }
});
