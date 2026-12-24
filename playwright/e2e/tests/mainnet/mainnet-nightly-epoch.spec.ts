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
  parseEventLogs,
  type Address,
  type Hash,
  type Hex
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';

import { parseBridgeConfig } from '../../../../src/lib/remote-config/schema';
import { expect, test } from '../../fixtures/two-wallets';
import {
  vaultBalanceByFaucetId,
  walletDiscoveredBaseFee,
  walletDiscoveredNativeFaucetId
} from '../../helpers/balance-truth';
import { reviewQueryParam, waitForReviewSubmitEnabled } from '../../helpers/bridge';
import { commandSendForm, confirmCommandSendReview, openCommandSendDetails } from '../../helpers/command-send';
import { selectSendNetwork } from '../../helpers/contact-network';
import { readTransactionRows, TxStatus, waitForTransactionRow } from '../../helpers/history';
import { mainnetChain, mainnetRpc } from '../../helpers/mainnet-bridge-sources';
import { epochReadOnlyProvider } from '../../helpers/mainnet-epoch-provider';
import { MAINNET_LOOP_LOSS_CAP, realizedMainnetLoopLoss } from '../../helpers/mainnet-loop-budget';
import { canonicalMainnetLoopFaucet } from '../../helpers/mainnet-loop-config';
import { loadMainnetOneClickSetup, mainnetConfigSource } from '../../helpers/mainnet-one-click-config';
import { readMainnetEvmHolding } from '../../helpers/mainnet-one-click-evm';
import { tokenValueUsdMicro } from '../../helpers/mainnet-one-click-plan';
import { fetchMainnetOneClickUsdPrices, mainnetOneClickPriceId } from '../../helpers/mainnet-one-click-prices';
import { nightlyAmount, nightlyDuration, observeNightly, observedStage } from '../../reporting/nightly-observation';

type CounterpartySdk = typeof import('../../../../scripts/helpers/mainnet-epoch-counterparty-sdk');

const ARBITRUM_CHAIN_ID = 42161;
const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
const ZERO_HASH: Hex = `0x${'0'.repeat(64)}`;
const SETTLE_TIMEOUT_MS = 10 * 60_000;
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

function writeEpochSummary(summary: Record<string, unknown>, lines: string[]): void {
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/mainnet-epoch-summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync('test-results/mainnet-epoch-summary.md', `${lines.join('\n')}\n`);
}

function extractErc20Received(
  logs: Parameters<typeof parseEventLogs>[0]['logs'],
  token: Address,
  recipient: Address
): bigint {
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs, strict: true }).filter(
    log =>
      log.address.toLowerCase() === token.toLowerCase() &&
      log.args.to.toLowerCase() === recipient.toLowerCase() &&
      log.args.from.toLowerCase() !== recipient.toLowerCase()
  );
  const transfer = transfers[0];
  if (!transfer || transfers.length !== 1) {
    throw new Error(`Expected exactly one Arbitrum USDC Transfer to ${recipient}, found ${transfers.length}`);
  }
  return transfer.args.value;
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
    transport: http(mainnetRpc(ARBITRUM_CHAIN_ID), { retryCount: 0 })
  });
  const walletClient = createWalletClient({
    account: evmAccount,
    chain: arbitrum,
    transport: http(mainnetRpc(ARBITRUM_CHAIN_ID), { retryCount: 0 })
  });

  await walletB.recoverGuardianFromHotKey(keyPair);
  await walletB.triggerSync(true);
  await walletB.claimAllNotes(600_000);
  await walletB.refreshBalancesLanded(90_000);

  const guardianAddress = await walletB.getAccountAddress();
  const guardianHex = canonicalMainnetLoopFaucet(guardianAddress);
  const configRes = await fetch(mainnetConfigSource(), { headers: { Accept: 'application/json' } });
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

  const setup = await loadMainnetOneClickSetup(fetch, fetch, walletB.extensionId);
  if (!setup) throw new Error('Owned nightly token/config overlay is required for Epoch');
  const nativeFaucet = await walletDiscoveredNativeFaucetId(walletB.page);
  const baseFee = await walletDiscoveredBaseFee(walletB.page);
  if (!nativeFaucet || baseFee === null || baseFee < 1) throw new Error('Missing native fee asset or base fee');
  const nativeHex = canonicalMainnetLoopFaucet(nativeFaucet);
  const verifiedNative = setup.config.midenAssets.find(
    asset => canonicalMainnetLoopFaucet(asset.faucetId) === nativeHex
  );
  const arbAsset = setup.assets.find(
    asset =>
      asset.chainId === ARBITRUM_CHAIN_ID &&
      asset.symbol === 'USDC' &&
      asset.decimals === 6 &&
      asset.contractAddress?.toLowerCase() === arbTokenConfig.contractAddress.toLowerCase()
  );
  if (!verifiedNative || !arbAsset || !arbAsset.contractAddress || arbAsset.contractAddress === 'native') {
    throw new Error('Missing verified Epoch Arbitrum USDC or native USDCX asset binding');
  }

  const arbUsdc = getAddress(arbAsset.contractAddress);
  const prices = await fetchMainnetOneClickUsdPrices([
    ...new Set([mainnetOneClickPriceId(arbAsset, verifiedNative), 'usd-coin', 'ethereum'])
  ]);
  const stablePrice = prices.usdMicrosById['usd-coin'];
  const tokenPrice = prices.usdMicrosById[mainnetOneClickPriceId(arbAsset, verifiedNative)];
  const ethPrice = prices.usdMicrosById.ethereum;
  if (!stablePrice || !tokenPrice || !ethPrice) throw new Error('Missing USD prices for Epoch reserve checks');

  const midenBefore = await vaultBalanceByFaucetId(walletB.page, nativeFaucet);
  const evmBefore = await readMainnetEvmHolding(arbAsset, evmAccount.address);
  const midenFeeBudget = BigInt(baseFee) * MIDEN_TX_FEE_MULTIPLE * MIDEN_TX_COUNT;
  const evmGasFloor = evmBefore.gasReserveWei * 5n;
  if (evmBefore.nativeBalanceWei < evmGasFloor) {
    throw new Error(`Arbitrum ETH ${evmBefore.nativeBalanceWei} is below gas floor ${evmGasFloor}`);
  }

  const readOnly = epochReadOnlyProvider(allocatorUrl, ARBITRUM_CHAIN_ID, evmAccount.address);
  const forwardProvider = epochReadOnlyProvider(allocatorUrl, readOnly.sdk.MIDEN_VIRTUAL_CHAIN_ID, evmAccount.address);
  let principal: bigint | undefined;
  let forwardMinOut: bigint | undefined;
  for (const usdMicros of [1_000_000n, 2_000_000n, 5_000_000n]) {
    const candidate = (usdMicros * 1_000_000n + stablePrice - 1n) / stablePrice;
    if (midenBefore < candidate + midenFeeBudget) continue;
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
        midenReclaimHeight: '0'
      }
    });
    const quote = await readOnly.sdk
      .getIntentQuote(forwardProvider.config, { ...task, sponsorAddress: evmAccount.address, isNative: false })
      .catch(() => undefined);
    if (!quote?.success || quote.tokenIn !== candidate.toString() || !quote.tokenOut || BigInt(quote.tokenOut) <= 0n) {
      continue;
    }
    const worstCaseLoss =
      tokenValueUsdMicro(candidate, 6, stablePrice, true) -
      tokenValueUsdMicro(BigInt(quote.tokenOut), 6, tokenPrice, false) +
      tokenValueUsdMicro(midenFeeBudget, 6, stablePrice, true) +
      tokenValueUsdMicro(evmGasFloor, 18, ethPrice, true);
    if (worstCaseLoss <= MAINNET_LOOP_LOSS_CAP) {
      principal = candidate;
      forwardMinOut = BigInt(quote.tokenOut);
      break;
    }
  }
  if (!principal || !forwardMinOut) {
    throw new Error(`No funded Epoch USDCX -> Arbitrum USDC quote fits $${formatUnits(MAINNET_LOOP_LOSS_CAP, 6)} cap`);
  }

  // Forward leg via the real wallet Send/Bridge UI.
  // Register the nonce response listener before navigation because quotes/review fetch it on load.
  const forwardTiming = nightlyDuration();
  const beforeRows = new Set(
    (await readTransactionRows(walletB.page)).filter(row => row.type === 'bridged-send').map(row => row.id)
  );
  let capturedForwardNonce: string | undefined;
  const noncePromise = walletB.page.waitForResponse(
    response =>
      response
        .url()
        .toLowerCase()
        .includes(`/suggested-nonce/${readOnly.sdk.MIDEN_VIRTUAL_CHAIN_ID}/${evmAccount.address}`.toLowerCase()) &&
      response.ok(),
    { timeout: 120_000 }
  );
  void noncePromise.catch(() => {});
  const arbChainDef = mainnetChain(ARBITRUM_CHAIN_ID);
  await walletB.page.goto(
    `chrome-extension://${walletB.extensionId}/fullpage.html#/send?tokenId=${encodeURIComponent(nativeFaucet)}`
  );
  const sendForm = await commandSendForm(walletB.page, 30_000);
  await sendForm.getByTestId('send-recipient-input').fill(evmAccount.address);
  await selectSendNetwork(walletB.page, { id: 'arbitrum', name: arbChainDef.name }, 30_000);
  await sendForm.getByTestId('send-amount-input').fill(formatUnits(principal, 6));
  const sendDetails = await openCommandSendDetails(walletB.page, 30_000);
  const fastRoute = sendDetails.getByTestId('bridge-route-fast');
  await expect(fastRoute).toBeVisible({ timeout: 30_000 });
  await fastRoute.click({ timeout: 30_000 });
  await expect(fastRoute).toHaveText(/\$/, { timeout: 60_000 });
  await confirmCommandSendReview(walletB.page, 30_000);
  expect(reviewQueryParam(walletB.page.url(), 'network')).toBe('arbitrum');
  await waitForReviewSubmitEnabled(walletB.page, 120_000);
  await observedStage(
    observeForward,
    { key: 'submission', origin: 'wallet_ui', errorCode: 'submission_failed' },
    async () => {
      await walletB.page.getByTestId('send-review-submit').click({ timeout: 30_000 });
      await walletB.page.waitForURL(/generating-transaction/, { timeout: 180_000 });
    }
  );
  const nonceBody = await noncePromise
    .then(response => response.json() as Promise<{ nonce?: string }>)
    .catch(() => undefined);
  if (typeof nonceBody?.nonce === 'string') {
    capturedForwardNonce = BigInt(nonceBody.nonce).toString();
  }
  observeForward({ outcome: 'executed', offered: nightlyAmount({ symbol: 'USDCx', decimals: 6 }, principal) });

  let forwardRowId: string | undefined;
  await expect
    .poll(
      async () => {
        const fresh = (await readTransactionRows(walletB.page)).filter(
          row => row.type === 'bridged-send' && !beforeRows.has(row.id)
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
    row => row?.status === TxStatus.Completed || row?.status === TxStatus.Failed,
    { what: 'Epoch forward bridged-send transaction', timeoutMs: 300_000 }
  );
  if (completedForward.status !== TxStatus.Completed) {
    throw new Error(`Epoch forward failed (error=${completedForward.error ?? 'none'})`);
  }
  const extraNonce = completedForward.extraInputs?.nonce ?? completedForward.extraInputs?.intentNonce;
  const forwardNonce =
    capturedForwardNonce ??
    (typeof extraNonce === 'string' || typeof extraNonce === 'number' ? String(extraNonce) : undefined);
  if (!forwardNonce) {
    throw new Error('Could not determine Epoch forward intent nonce to track Arbitrum delivery');
  }

  let forwardFillHash: Hash | undefined;
  await observedStage(
    observeForward,
    { key: 'bridge_finality', origin: 'provider', timeoutMs: SETTLE_TIMEOUT_MS, errorCode: 'bridge_failed' },
    () =>
      expect
        .poll(
          async () => {
            const status = await readOnly.sdk.getIntentStatus(forwardProvider.config, evmAccount.address, forwardNonce);
            if (!Array.isArray(status)) return '';
            const leg = status.find(
              entry =>
                entry.chainId === ARBITRUM_CHAIN_ID &&
                ['success', 'completed'].includes(entry.status) &&
                typeof entry.transactionHash === 'string' &&
                isHash(entry.transactionHash)
            );
            forwardFillHash = leg?.transactionHash as Hash | undefined;
            return forwardFillHash ?? '';
          },
          { timeout: SETTLE_TIMEOUT_MS, intervals: [5_000, 10_000, 15_000] }
        )
        .not.toBe('')
  );

  const forwardReceipt = await publicClient.waitForTransactionReceipt({ hash: forwardFillHash!, timeout: 180_000 });
  if (forwardReceipt.status !== 'success') {
    throw new Error(`Epoch Arbitrum fill tx ${forwardFillHash} reverted`);
  }
  const receivedUsdc = extractErc20Received(forwardReceipt.logs, arbUsdc, evmAccount.address);
  expect(receivedUsdc, 'Epoch Arbitrum USDC received below forward minimum').toBeGreaterThanOrEqual(forwardMinOut);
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
  if (!discoveryQuote.success || !discoveryQuote.tokenOut || BigInt(discoveryQuote.tokenOut) <= 0n) {
    throw new Error(`Epoch reverse discovery quote failed for ${receivedUsdc} Arbitrum USDC`);
  }
  const reverseMinOut = BigInt(discoveryQuote.tokenOut);
  const reverseTask = await baseReverseTask(discoveryQuote.tokenOut);
  const reverseQuote = await sdk.getIntentQuote({
    sponsorAddress: evmAccount.address,
    taskTypeString: reverseTask.taskTypeString,
    intentData: reverseTask.intentData,
    isNative: false
  });
  if (!reverseQuote.success || BigInt(reverseQuote.tokenIn ?? '0') !== receivedUsdc) {
    throw new Error('Epoch reverse quote failed or drifted from exact received Arbitrum USDC');
  }
  const reverseWorstCaseLoss =
    tokenValueUsdMicro(principal, 6, stablePrice, true) -
    tokenValueUsdMicro(BigInt(discoveryQuote.tokenOut), 6, stablePrice, false) +
    tokenValueUsdMicro(midenFeeBudget, 6, stablePrice, true) +
    tokenValueUsdMicro(evmGasFloor, 18, ethPrice, true);
  if (reverseWorstCaseLoss > MAINNET_LOOP_LOSS_CAP) {
    throw new Error(
      `Epoch round-trip worst-case loss $${formatUnits(reverseWorstCaseLoss, 6)} exceeds $${formatUnits(MAINNET_LOOP_LOSS_CAP, 6)}`
    );
  }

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
  const reverseNonce = String(solveResult?.intentRequestData?.compact?.nonce ?? '');
  if (!/^\d+$/.test(reverseNonce)) {
    throw new Error('Epoch reverse solveIntent did not return an intent nonce');
  }
  observeReverse({ outcome: 'executed', offered: nightlyAmount({ symbol: 'USDC', decimals: 6 }, receivedUsdc) });

  let returnNoteId: string | undefined;
  await observedStage(
    observeReverse,
    { key: 'bridge_finality', origin: 'provider', timeoutMs: SETTLE_TIMEOUT_MS, errorCode: 'bridge_failed' },
    () =>
      expect
        .poll(
          async () => {
            const status = await sdk.getIntentStatus(evmAccount.address, reverseNonce);
            if (!Array.isArray(status)) return '';
            const leg = status.find(
              entry =>
                entry.chainId === sdkMod.MIDEN_VIRTUAL_CHAIN_ID &&
                ['success', 'completed'].includes(entry.status) &&
                typeof Reflect.get(entry, 'midenNoteId') === 'string'
            );
            returnNoteId = leg ? String(Reflect.get(leg, 'midenNoteId')) : undefined;
            return returnNoteId ?? '';
          },
          { timeout: SETTLE_TIMEOUT_MS, intervals: [5_000, 10_000, 15_000] }
        )
        .not.toBe('')
  );

  // Wait for the returned USDCX note to arrive on Miden, then claim it through the real wallet Claim UI.
  await observedStage(
    observeReverse,
    { key: 'claim', origin: 'wallet_ui', timeoutMs: 600_000, errorCode: 'claim_unconfirmed' },
    async () => {
      const readReturnPending = () =>
        walletB.page.evaluate(async id => {
          const storage = await new Promise<{ miden_sync_data?: { notes?: Array<{ id?: string }> } }>(resolve => {
            chrome.storage.local.get(['miden_sync_data'], items => resolve(items));
          });
          return (storage?.miden_sync_data?.notes ?? []).some(note => note.id === id);
        }, returnNoteId);
      const minExpectedAfter = midenBefore - principal - midenFeeBudget + reverseMinOut;
      let sawPending = false;
      await expect
        .poll(
          async () => {
            await walletB.triggerSync(true);
            if (await readReturnPending()) sawPending = true;
            await walletB.claimAllNotes(600_000);
            await walletB.refreshBalancesLanded(90_000);
            const stillPending = await readReturnPending();
            const balance = await vaultBalanceByFaucetId(walletB.page, nativeFaucet);
            return !stillPending && (sawPending || balance >= minExpectedAfter);
          },
          {
            timeout: 600_000,
            intervals: [10_000],
            message: `Epoch return note ${returnNoteId} did not settle into Guardian vault within 600000ms`
          }
        )
        .toBe(true);
    }
  );

  await walletB.refreshBalancesLanded(90_000);
  const midenAfter = await vaultBalanceByFaucetId(walletB.page, nativeFaucet);
  const evmAfter = await readMainnetEvmHolding(arbAsset, evmAccount.address);
  const lossUsdMicros = realizedMainnetLoopLoss([
    { identity: `miden:${nativeHex}`, decimals: 6, usdMicros: stablePrice, before: midenBefore, after: midenAfter },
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
    `Epoch round-trip loss $${formatUnits(lossUsdMicros, 6)} exceeded $${formatUnits(MAINNET_LOOP_LOSS_CAP, 6)}`
  ).toBeLessThanOrEqual(MAINNET_LOOP_LOSS_CAP);

  observeReverse(
    {
      outcome: 'bridge_completion_asserted',
      received: nightlyAmount({ symbol: 'USDCx', decimals: 6 }, BigInt(discoveryQuote.tokenOut))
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
      reverseNonce,
      returnNoteId,
      lossUsdMicros: lossUsdMicros.toString(),
      lossCapUsdMicros: MAINNET_LOOP_LOSS_CAP.toString()
    },
    [
      '### Mainnet Epoch Intents (USDCX <-> Arbitrum USDC)',
      '- Status: PASS',
      `- Principal: ${formatUnits(principal, 6)} USDCX`,
      `- Forward fill (Arbitrum): ${forwardFillHash} (received ${formatUnits(receivedUsdc, 6)} USDC)`,
      `- Reverse return note (Miden): ${returnNoteId}`,
      `- Realized loss: $${formatUnits(lossUsdMicros, 6)} / $${formatUnits(MAINNET_LOOP_LOSS_CAP, 6)} cap`
    ]
  );
});
