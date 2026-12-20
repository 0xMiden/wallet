import { expect } from '@playwright/test';
import { parseQuoteFromPath } from '@epoch-protocol/epoch-commons-sdk';
import {
  BaseError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  createPublicClient,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  isHash,
  type Hex
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Endpoint, NoteId, RpcClient } from '@miden-sdk/miden-sdk';
import { createHmac, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

import { ACTIVITY_PENDING_PATH } from '../../../src/app/pages/activity-paths';
import { isRecord } from '../../../src/lib/update/guards';
import { withRpcTimeout } from '../../../src/lib/miden-chain/rpc-timeout';
import { WcCounterparty } from '../ios/helpers/wc-counterparty';
import { getEnvironmentConfig } from '../config/environments';
import type { GuardianAwareWalletPage } from '../fixtures/two-wallets';
import { vaultBalanceByFaucetId } from './balance-truth';
import { waitForReviewSubmitEnabled } from './bridge';
import { mainnetChain, mainnetRpc } from './mainnet-bridge-sources';
import {
  saveMainnetEpochCheckpoint,
  type MainnetEpochCheckpoint,
  type EpochForwardAuthority
} from './mainnet-epoch-checkpoint';
import { epochReadOnlyProvider } from './mainnet-epoch-provider';
import { observeEpochSolveFailure, unresolvedSubmissionError } from './mainnet-epoch-diagnostics';
import {
  inspectEpochCollateralRequest,
  inspectEpochForwardQuote,
  inspectEpochReturnNote,
  inspectEpochRefundNote,
  mainnetConsumeRequestHash
} from './mainnet-epoch-request';
import { runGuardedEpochForward } from './mainnet-epoch-ui';
import {
  TxStatus,
  USER_CANCELLED_REASON,
  assertNeverStartedBuilding,
  assertStaysCancelledWithQueueLive,
  openHistoryDetails,
  plantQueueBlocker,
  readTransactionRow,
  readTransactionRowsWithBytes,
  releaseQueueBlocker,
  waitForTransactionRow,
  readTransactionRows,
  type TransactionRowSnapshot
} from './history';
import { canonicalMainnetLoopFaucet } from './mainnet-loop-config';
import { readMainnetMidenBlock } from './mainnet-miden-read';
import { awaitMainnetLoopAuthorization } from './mainnet-loop-authorization';
import { armMainnetConsumeAuthorization, releaseMainnetConsumeAuthorization } from './mainnet-consume-authorization';
import {
  armMainnetSendAuthorization,
  releaseMainnetSendAuthorization,
  type MainnetSendHandle
} from './mainnet-send-authorization';
import {
  createEpochEvmSender,
  reconcileEpochEvmReceipts,
  inspectEpochForwardReceipt,
  type EpochEvmRecoveryEvidence
} from './mainnet-epoch-evm';
import { planEpochRoundTrip } from './mainnet-epoch-ui';
import { closeEpochUnminedDeposit } from './mainnet-epoch-unmined';
import { realizedMainnetLoopLoss } from './mainnet-loop-budget';
import { fetchMainnetOneClickUsdPrices } from './mainnet-one-click-prices';
import { exportPublicInputNote } from './swap';
import { BRIDGE_DEPOSIT_LAYER } from './send-flow-scripts';
import { evmChainSlug } from '../../../src/lib/remote-config/chains';

let epochReturnDiagnosticKey: Buffer | undefined;

async function withEpochReturnStage<T>(
  stage: 'provider-note-readiness' | 'wallet-sync' | 'note-import' | 'note-inspection',
  checkpointPath: string,
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    try {
      const message =
        error instanceof Error ? error.message : typeof error === 'string' ? error : 'non-error rejection';
      // An unretained process key prevents guessing low-entropy secrets from public fingerprints.
      epochReturnDiagnosticKey ??= randomBytes(32);
      writeFileSync(
        `${checkpointPath}.return-readiness-failure.json`,
        JSON.stringify({
          stage,
          observedAt: new Date().toISOString(),
          errorSha256: createHmac('sha256', epochReturnDiagnosticKey).update(message).digest('hex')
        }) + '\n',
        { mode: 0o600 }
      );
    } catch {
      // Diagnostic I/O must never replace the original claim failure.
    }
    throw error;
  }
}

async function assertEpochOriginalPortfolio(
  wallet: GuardianAwareWalletPage,
  state: MainnetEpochCheckpoint
): Promise<void> {
  if ((await wallet.getAccountAddress()) !== state.account)
    throw new Error('Epoch Guardian actor or native portfolio changed before forward execution');
  await expect
    .poll(() => vaultBalanceByFaucetId(wallet.page, state.native.faucetId), {
      timeout: 30_000,
      message: 'Epoch native portfolio must match its original snapshot before forward execution'
    })
    .toBe(BigInt(state.native.balance));
  const client = createPublicClient({
    chain: mainnetChain(state.evm.chainId),
    transport: http(mainnetRpc(state.evm.chainId), { retryCount: 0 })
  });
  const account = getAddress(state.evm.account);
  if (
    (await client.getBalance({ address: account })) !== BigInt(state.evm.nativeBalance) ||
    (await client.readContract({
      address: getAddress(state.evm.token),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [account]
    })) !== BigInt(state.evm.tokenBalance)
  )
    throw new Error('Epoch EVM portfolio changed before forward execution');
}

export async function verifyUnstartedEpochForward(
  wallet: GuardianAwareWalletPage,
  state: MainnetEpochCheckpoint
): Promise<void> {
  const windowEnd = Math.max(Date.parse(state.createdAt), Date.parse(state.pricedAt)) + 600_000;
  if (
    state.phase !== 'forward-authorized' ||
    state.forwardNoteId ||
    state.forwardAuthority ||
    state.forwardRequestAuthority ||
    state.forwardMidenTxId ||
    state.forwardReceived ||
    state.forwardEvmTxHash ||
    state.reverseNonce !== undefined ||
    state.reverseAuthority ||
    state.transactions?.length ||
    state.consumeAuthority ||
    state.returnMidenTxId ||
    state.returnNoteId ||
    state.reverseReceived ||
    state.evmNonceBefore !== undefined ||
    state.paidMidenFees !== '0' ||
    state.paidEvmFees !== '0' ||
    !Number.isFinite(windowEnd) ||
    Date.now() <= windowEnd
  )
    throw new Error('Original Epoch pre-authorization is live or has an unresolved execution fingerprint');
  await assertEpochOriginalPortfolio(wallet, state);
  const provider = epochReadOnlyProvider(state.allocatorUrl, state.virtualChainId, state.evm.account);
  const status = await provider.sdk.getIntentStatus(provider.config, state.evm.account, state.forwardNonce);
  if (!Array.isArray(status) || status.length !== 0)
    throw new Error('Original Epoch intent is registered or its unused outcome is unknown');
}

export async function verifyReclaimedEpochCollateral(
  wallet: GuardianAwareWalletPage,
  state: MainnetEpochCheckpoint
): Promise<void> {
  if (
    state.sourceRunId !== '49884307688' ||
    state.authorizationRunId !== '49884307688' ||
    state.phase !== 'recovery-required' ||
    state.forwardNoteId !== '0x8b0783d36fb005a1abab9b56ae21b5673f705e4f149f478c926987cebcfca052' ||
    state.forwardMidenTxId !== '0x8d4dd1ed9cef5f37f22871c1eacaf28a517c1ac5f620ca4f391dbbb9dbba893e' ||
    state.principal !== '1000421' ||
    state.forwardAuthority?.reclaimHeight !== 1819577 ||
    state.forwardReceived ||
    state.forwardEvmTxHash ||
    state.reverseNonce !== undefined ||
    state.reverseAuthority ||
    state.transactions?.length ||
    state.consumeAuthority ||
    state.returnMidenTxId ||
    state.returnNoteId ||
    state.reverseReceived ||
    state.paidMidenFees !== '133' ||
    state.paidEvmFees !== '0'
  )
    throw new Error('Reclaimed Epoch collateral checkpoint does not match pinned run 49884307688');
  if ((await wallet.getAccountAddress()) !== state.account)
    throw new Error('Epoch recovery Guardian account changed');
  const provider = epochReadOnlyProvider(state.allocatorUrl, state.virtualChainId, state.evm.account);
  const status = await provider.sdk.getIntentStatus(provider.config, state.evm.account, state.forwardNonce);
  if (!Array.isArray(status) || status.length !== 0)
    throw new Error('Original Epoch intent is registered or its unused outcome is unknown');
  const rpc = new RpcClient(new Endpoint(getEnvironmentConfig().rpcUrl));
  const notes = await withRpcTimeout(
    () => rpc.getNotesById([NoteId.fromHex(state.forwardNoteId!)]),
    'Epoch reclaimed collateral note',
    { retries: 0 }
  );
  if (
    notes.length !== 1 ||
    notes[0]?.noteId.toString() !== state.forwardNoteId ||
    notes[0].metadata.sender().toString() !== state.accountHex ||
    notes[0].inclusionProof.location().blockNum() !== 1813385
  )
    throw new Error('Epoch reclaimed collateral note does not match on-chain inclusion evidence');
  const nullifier = notes[0].asInputNote()?.note().nullifier();
  if (!nullifier || nullifier.toHex() !== '0x51ef45f13a1ea064042dee328caa137a229204eb157d72a9fc54748f13f15919')
    throw new Error('Epoch reclaimed collateral nullifier does not match pinned note');
  const commitHeight = await withRpcTimeout(
    () => rpc.getNullifierCommitHeight(nullifier, 1813385),
    'Epoch reclaimed collateral nullifier',
    { retries: 0 }
  );
  if (commitHeight !== 1825549 || commitHeight < state.forwardAuthority.reclaimHeight)
    throw new Error('Epoch reclaimed collateral nullifier commit height does not match run 49984721311');
}

/** Runtime adapter; funded entry remains disabled until all recovery/return drivers are complete. */
export async function runEpochForward(
  wallet: GuardianAwareWalletPage,
  state: MainnetEpochCheckpoint,
  path: string,
  runId: string,
  gatePath: string,
  signal: AbortSignal
): Promise<void> {
  const age = Date.now() - Date.parse(state.createdAt);
  if (
    state.phase !== 'forward-authorized' ||
    state.sourceRunId !== runId ||
    state.authorizationRunId !== runId ||
    state.forwardNoteId ||
    state.forwardAuthority ||
    state.forwardRequestAuthority ||
    state.forwardMidenTxId ||
    state.transactions?.length ||
    age < 0 ||
    age > 600_000 ||
    Date.now() - Date.parse(state.pricedAt) > 600_000
  )
    throw new Error('Epoch forward requires fresh unused same-run authorization');
  await assertEpochOriginalPortfolio(wallet, state);
  const account = getAddress(state.evm.account);
  const networkId = evmChainSlug(state.evm.chainId);
  if (!networkId) throw new Error('Unknown Epoch mainnet destination');
  // Native USDCX's generic picker selects Circle; use the existing explicit Epoch review.
  const params = new URLSearchParams({
    amount: formatUnits(BigInt(state.principal), 6),
    to: account,
    tokenId: state.native.faucetId,
    network: networkId,
    route: 'epoch'
  });
  await wallet.page.goto(`chrome-extension://${wallet.extensionId}/fullpage.html#/send/review?${params}`);
  await waitForReviewSubmitEnabled(wallet.page, 90_000);
  const oldIds = new Set((await readTransactionRowsWithBytes(wallet.page, 'bridged-send')).map(row => row.id));
  const blocker = await plantQueueBlocker(wallet.page);
  let queued: TransactionRowSnapshot | undefined;
  let authority: EpochForwardAuthority | undefined;
  let sdkHandle: MainnetSendHandle | undefined;
  const persist = () => {
    state.updatedAt = new Date().toISOString();
    saveMainnetEpochCheckpoint(path, state);
  };
  const service = state.allocatorUrl.replace(/\/+$/, '');
  await runGuardedEpochForward({
    enqueue: async () => {
      await wallet.page.getByTestId('send-review-submit').click();
      await expect
        .poll(
          async () => {
            const rows = (await readTransactionRowsWithBytes(wallet.page, 'bridged-send')).filter(
              row => !oldIds.has(row.id)
            );
            if (rows.length > 1) throw new Error('Ambiguous Epoch forward queue rows');
            queued = rows[0];
            if (queued && queued.status !== TxStatus.Queued)
              throw new Error('Epoch queue hold failed before inspection');
            return queued?.status;
          },
          { timeout: 90_000 }
        )
        .toBe(TxStatus.Queued);
    },
    inspect: async () => {
      if (!queued?.requestBytes || !queued.extraInputs) throw new Error('Missing actual queued Epoch execution bytes');
      assertNeverStartedBuilding(queued, 'before Epoch collateral inspection', TxStatus.Queued);
      const extra = queued.extraInputs;
      if (
        extra.provider !== 'epoch' ||
        extra.destinationNetwork !== state.evm.chainId ||
        typeof extra.destinationAddress !== 'string' ||
        extra.destinationAddress.toLowerCase() !== account.toLowerCase() ||
        queued.amount !== state.principal ||
        typeof extra.reclaimHeight !== 'number'
      )
        throw new Error('Epoch queued row differs from its authorized route');
      // shortcut: Playwright retains 100 requests; missing SDK inputs fail closed, use scoped capture if valid traffic exceeds this window.
      const requests = await wallet.page.requests();
      const quote = requests.findLast(request => request.url() === `${service}/checkIfDepositNeeded`);
      const nonceRequest = requests.findLast(
        request =>
          request.url().toLowerCase() === `${service}/suggested-nonce/${state.virtualChainId}/${account}`.toLowerCase()
      );
      const response = await nonceRequest?.response();
      if (!quote || !response?.ok()) throw new Error('Missing actual SDK quote or latest nonce response');
      const body: unknown = await response.json();
      if (
        !isRecord(body) ||
        typeof body.nonce !== 'string' ||
        !/^(?:0x[0-9a-f]{1,64}|0|[1-9]\d{0,77})$/i.test(body.nonce)
      )
        throw new Error('Invalid actual SDK nonce response');
      const currentBlock = await readMainnetMidenBlock(getEnvironmentConfig().rpcUrl);
      const payload = quote.postDataJSON();
      const binding = inspectEpochForwardQuote(state, payload, currentBlock, BigInt(body.nonce).toString());
      const inspected = inspectEpochCollateralRequest(state, Uint8Array.from(queued.requestBytes), {
        currentBlock,
        reclaimHeight: extra.reclaimHeight,
        bindingHash: binding.bindingHash
      });
      authority = {
        minimumOutput: payload.compact.mandate.minTokenOut,
        bindingHash: binding.bindingHash,
        reclaimHeight: inspected.reclaimHeight,
        mandateReclaimHeight: binding.mandateReclaimHeight
      };
      return { rowId: queued.id, ...inspected };
    },
    persist: async inspection => {
      if (!authority) throw new Error('Missing exact inspected Epoch collateral authority');
      state.forwardNoteId = inspection.noteId;
      state.forwardAuthority = authority;
      persist();
      await awaitMainnetLoopAuthorization(path, gatePath, signal);
    },
    release: async () => {
      const fresh = (await readTransactionRowsWithBytes(wallet.page, 'bridged-send')).find(
        row => row.id === queued?.id
      );
      if (
        !fresh?.requestBytes ||
        !queued?.requestBytes ||
        fresh.requestBytes.length !== queued.requestBytes.length ||
        fresh.requestBytes.some((value, index) => value !== queued?.requestBytes?.[index])
      )
        throw new Error('Epoch request bytes changed after inspection');
      assertNeverStartedBuilding(fresh, 'immediately before Epoch queue release', TxStatus.Queued);
      const currentBlock = await readMainnetMidenBlock(getEnvironmentConfig().rpcUrl);
      if (
        signal.aborted ||
        !authority ||
        authority.mandateReclaimHeight <= currentBlock ||
        Date.now() - Date.parse(state.createdAt) > 600_000 ||
        Date.now() - Date.parse(state.pricedAt) > 600_000
      )
        throw new Error('Epoch authorization became stale or aborted while awaiting upload');
      inspectEpochCollateralRequest(state, Uint8Array.from(fresh.requestBytes), {
        currentBlock,
        reclaimHeight: authority.reclaimHeight,
        bindingHash: authority.bindingHash
      });
      if ((await vaultBalanceByFaucetId(wallet.page, state.native.faucetId)) !== BigInt(state.native.balance))
        throw new Error('Epoch native portfolio changed while awaiting authorization upload');
      if (!state.forwardNoteId) throw new Error('Missing original reviewed Epoch collateral identity');
      sdkHandle = await armMainnetSendAuthorization(wallet.page, {
        kind: 'epoch',
        accountId: state.accountHex,
        faucetId: state.native.hex,
        amount: state.principal,
        noteId: state.forwardNoteId,
        expiresAt: Math.min(Date.parse(state.createdAt), Date.parse(state.pricedAt)) + 600_000
      });
      await releaseQueueBlocker(wallet.page, blocker);
    },
    authorizeSigned: async () => {
      const handle = sdkHandle;
      if (!handle) throw new Error('Missing original Epoch SDK authorization handle');
      await releaseMainnetSendAuthorization(wallet.page, handle, {
        checkpointPath: path,
        gatePath: `${gatePath}.sdk`,
        signal,
        persist: async request => {
          if (request.noteId !== state.forwardNoteId || request.orderId !== undefined)
            throw new Error('Final Epoch SDK authority changed its collateral identity');
          state.forwardRequestAuthority = { ...request, expiresAt: handle.expiresAt };
          persist();
        }
      });
    },
    settle: async () => {
      if (!queued) throw new Error('Lost Epoch queue identity after release');
      await waitForTransactionRow(
        wallet.page,
        queued.id,
        value => value?.status === TxStatus.Completed || value?.status === TxStatus.Failed,
        { what: 'the exact Epoch collateral receipt', timeoutMs: 300_000 }
      );
      const row = (await readTransactionRowsWithBytes(wallet.page, 'bridged-send')).find(
        value => value.id === queued?.id
      );
      if (
        !row ||
        row.status !== TxStatus.Completed ||
        !row.transactionId ||
        !isHash(row.transactionId) ||
        !row.outputNoteIds?.includes(state.forwardNoteId ?? '') ||
        row.feeAmount === undefined ||
        !/^(0|[1-9]\d*)$/.test(row.feeAmount) ||
        !row.feeFaucetId ||
        canonicalMainnetLoopFaucet(row.feeFaucetId) !== state.native.hex
      )
        throw new Error('Missing exact Epoch collateral transaction, output note or fee receipt');
      state.forwardMidenTxId = row.transactionId;
      state.paidMidenFees = row.feeAmount;
      persist();
      await recoverEpochForward(wallet, state, path, signal);
    },
    cancelQueued: async () => {
      if (!queued) return false;
      const before = await readTransactionRow(wallet.page, queued.id);
      if (!before) return false;
      assertNeverStartedBuilding(before, 'before cancelling rejected Epoch collateral', TxStatus.Queued);
      await openHistoryDetails(wallet, queued.id);
      await wallet.page.getByTestId('history-cancel-button').click();
      const failed = await waitForTransactionRow(wallet.page, queued.id, row => row?.status === TxStatus.Failed, {
        what: 'confirmed Epoch queue cancellation',
        timeoutMs: 60_000
      });
      assertNeverStartedBuilding(failed, 'after Epoch queue cancellation', TxStatus.Failed);
      return failed.error === USER_CANCELLED_REASON;
    },
    unspent: async () => {
      await releaseQueueBlocker(wallet.page, blocker);
      if (!queued) throw new Error('Missing cancelled Epoch row');
      await assertStaysCancelledWithQueueLive(wallet.page, queued.id, USER_CANCELLED_REASON, { forMs: 15_000 });
      state.phase = 'unspent';
      persist();
    },
    uncertain: async () => {
      state.phase = 'recovery-required';
      persist();
    }
  });
}

/** Reconcile the original completed collateral receipt and provider payout; never enqueue another mint. */
export async function recoverEpochForward(
  wallet: GuardianAwareWalletPage,
  state: MainnetEpochCheckpoint,
  path: string,
  signal: AbortSignal
): Promise<void> {
  if (
    !state.forwardAuthority ||
    !state.forwardNoteId ||
    !state.forwardMidenTxId ||
    state.reverseNonce !== undefined ||
    state.transactions?.length ||
    state.consumeAuthority ||
    (await wallet.getAccountAddress()) !== state.account
  )
    throw new Error('Epoch forward reconciliation requires its original collateral receipt and no later submission');
  const account = getAddress(state.evm.account);
  const client = createPublicClient({
    chain: mainnetChain(state.evm.chainId),
    transport: http(mainnetRpc(state.evm.chainId), { retryCount: 0 })
  });
  const provider = epochReadOnlyProvider(state.allocatorUrl, state.virtualChainId, account);
  let fill: string | undefined;
  await expect
    .poll(
      async () => {
        if (signal.aborted) throw new Error('Epoch forward reconciliation aborted');
        const status = await provider.sdk.getIntentStatus(provider.config, account, state.forwardNonce);
        if (!Array.isArray(status)) throw new Error('Invalid Epoch status response');
        const hashes = new Set(
          status
            .filter(
              leg =>
                leg.chainId === state.evm.chainId &&
                ['success', 'completed'].includes(leg.status) &&
                typeof leg.transactionHash === 'string'
            )
            .map(leg => leg.transactionHash)
        );
        if (hashes.size > 1) throw new Error('Ambiguous Epoch destination receipts');
        fill = [...hashes][0] ?? undefined;
        return !!fill;
      },
      { timeout: 300_000, intervals: [5000, 10000, 15000] }
    )
    .toBe(true);
  if (!fill || !isHash(fill)) throw new Error('Epoch did not provide an exact destination transaction');
  const receipt = await client.getTransactionReceipt({ hash: fill });
  const received = inspectEpochForwardReceipt(state, fill, receipt);
  await wallet.refreshBalancesLanded(90_000);
  const tokenBalance = await client.readContract({
    address: getAddress(state.evm.token),
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [account]
  });
  if (
    (await vaultBalanceByFaucetId(wallet.page, state.native.faucetId)) !==
      BigInt(state.native.balance) - BigInt(state.principal) - BigInt(state.paidMidenFees) ||
    tokenBalance !== BigInt(state.evm.tokenBalance) + received ||
    (await client.getBalance({ address: account })) !== BigInt(state.evm.nativeBalance)
  )
    throw new Error('Epoch forward portfolio does not equal its exact receipts');
  state.forwardEvmTxHash = fill;
  state.forwardReceived = received.toString();
  state.phase = 'forward-settled';
  state.updatedAt = new Date().toISOString();
  saveMainnetEpochCheckpoint(path, state);
}

export async function persistEpochEvmCheckpoint(
  state: MainnetEpochCheckpoint,
  path: string,
  gatePath: string,
  signal: AbortSignal
): Promise<void> {
  state.updatedAt = new Date().toISOString();
  saveMainnetEpochCheckpoint(path, state);
  const transactions = state.transactions;
  if (transactions?.length && transactions.at(-1)?.feeWei === undefined)
    await awaitMainnetLoopAuthorization(path, `${gatePath}.evm-${transactions.length}`, signal);
}

/** Uses the existing EVM key only after the live UI's exact return authorization has been uploaded. */
export async function runEpochReverse(
  wallet: GuardianAwareWalletPage,
  state: MainnetEpochCheckpoint,
  path: string,
  runId: string,
  key: Hex,
  gatePath: string,
  signal: AbortSignal
): Promise<void> {
  if (
    state.phase !== 'forward-settled' ||
    !state.forwardAuthority ||
    state.sourceRunId !== runId ||
    state.authorizationRunId !== runId ||
    state.transactions?.length ||
    state.returnMidenTxId ||
    state.reverseNonce !== undefined ||
    state.reverseAuthority ||
    state.consumeAuthority ||
    (await wallet.getAccountAddress()) !== state.account
  )
    throw new Error('Epoch return requires the original same-run, actually settled collateral authority');
  const evm = privateKeyToAccount(key);
  if (evm.address.toLowerCase() !== state.evm.account.toLowerCase()) throw new Error('Epoch EVM actor changed');
  const client = createPublicClient({
    chain: mainnetChain(state.evm.chainId),
    transport: http(mainnetRpc(state.evm.chainId), { retryCount: 0 })
  });
  const token = getAddress(state.evm.token);
  const tokenBalance = () =>
    client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [evm.address] });
  const persist = async () => {
    state.updatedAt = new Date().toISOString();
    saveMainnetEpochCheckpoint(path, state);
  };
  const blocker = await plantQueueBlocker(wallet.page);
  let sender: ReturnType<typeof createEpochEvmSender> | undefined;
  let failed = false;
  let preparing = false;
  const counterparty = new WcCounterparty({
    privateKey: key,
    chainId: state.evm.chainId,
    sessionChainIds: [state.evm.chainId],
    rpcUrl: mainnetRpc(state.evm.chainId),
    send: async (transaction, counterpartySignal) => {
      try {
        const activeSignal = AbortSignal.any([signal, counterpartySignal]);
        if (failed || activeSignal.aborted) throw new Error('Epoch return signing is already blocked');
        if (!sender) {
          if (preparing) throw new Error('Concurrent Epoch return authorization is blocked');
          preparing = true;
          const service = state.allocatorUrl.replace(/\/+$/, '');
          const requests = await wallet.page.requests();
          const quoteRequest = requests.findLast(request => request.url() === `${service}/checkIfDepositNeeded`);
          const nonceRequest = requests.findLast(
            request =>
              request.url().toLowerCase() ===
              `${service}/suggested-nonce/${state.evm.chainId}/${evm.address}`.toLowerCase()
          );
          const quoteResponse = await quoteRequest?.response();
          const nonceResponse = await nonceRequest?.response();
          if (!quoteRequest || !quoteResponse?.ok() || !nonceResponse?.ok())
            throw new Error('Missing live Epoch reverse SDK exchange');
          const rawQuote: unknown = await quoteResponse.json();
          const pathQuote =
            isRecord(rawQuote) && Array.isArray(rawQuote.path) ? parseQuoteFromPath(rawQuote.path[0]) : null;
          const quote =
            isRecord(rawQuote) && rawQuote.success !== false
              ? {
                  tokenIn: rawQuote.tokenIn === undefined ? pathQuote?.tokenIn : rawQuote.tokenIn,
                  tokenOut: rawQuote.tokenOut === undefined ? pathQuote?.tokenOut : rawQuote.tokenOut
                }
              : null;
          const nonce: unknown = await nonceResponse.json();
          const payload = quoteRequest.postDataJSON();
          if (
            !isRecord(quote) ||
            typeof quote.tokenIn !== 'string' ||
            !/^[1-9]\d{0,77}$/.test(quote.tokenIn) ||
            BigInt(quote.tokenIn) >= 1n << 256n ||
            quote.tokenOut !== state.reverseMinimum ||
            !isRecord(nonce) ||
            typeof nonce.nonce !== 'string' ||
            !/^(?:0x[0-9a-f]{1,64}|0|[1-9]\d{0,77})$/i.test(nonce.nonce) ||
            !isRecord(payload) ||
            !isRecord(payload.compact) ||
            typeof payload.compact.expires !== 'string' ||
            !/^[1-9]\d{0,77}$/.test(payload.compact.expires)
          )
            throw new Error('Invalid live Epoch return amounts or nonce');
          const provider = epochReadOnlyProvider(state.allocatorUrl, state.evm.chainId, evm.address);
          const metadata = await provider.sdk.resolveServiceConfiguration(provider.config, state.evm.chainId);
          if (
            getAddress(metadata.compactAddress) !== getAddress(state.evm.compact) ||
            getAddress(metadata.allocatorAddress) !== getAddress(state.evm.allocator) ||
            metadata.midenMainnetVirtualChainId !== state.virtualChainId
          )
            throw new Error('Epoch live contract or network metadata changed');
          const expiry = BigInt(payload.compact.expires);
          const now = Math.floor(Date.now() / 1000);
          const ttl = metadata.compactExpirySeconds + metadata.compactExpiryBufferSeconds;
          if (expiry < BigInt(now) || expiry > BigInt(now + ttl + 1))
            throw new Error('Epoch compact expiry exceeds live metadata');
          const lockTag = provider.sdk.createLockTag(
            BigInt(metadata.compactLockResetPeriod),
            BigInt(metadata.compactLockScope),
            provider.sdk.getAllocatorId(getAddress(state.evm.allocator))
          );
          const pendingNonce = await client.getTransactionCount({ address: evm.address, blockTag: 'pending' });
          if (pendingNonce !== (await client.getTransactionCount({ address: evm.address, blockTag: 'latest' })))
            throw new Error('Existing EVM account has an unrelated pending transaction');
          const prices = await fetchMainnetOneClickUsdPrices(['usd-coin', 'ethereum']);
          const stable = prices.usdMicrosById['usd-coin'];
          const gasPrice = prices.usdMicrosById.ethereum;
          if (!stable || !gasPrice) throw new Error('Missing fresh Epoch return market prices');
          const stableCeiling = [stable, BigInt(state.native.usdMicros), BigInt(state.evm.tokenUsdMicros)].reduce(
            (left, right) => (left > right ? left : right)
          );
          const gasCeiling =
            gasPrice > BigInt(state.evm.nativeUsdMicros) ? gasPrice : BigInt(state.evm.nativeUsdMicros);
          const reverse: MainnetEpochCheckpoint = {
            ...state,
            phase: 'reverse-authorized',
            reverseNonce: BigInt(nonce.nonce).toString(),
            returnAmount: quote.tokenIn,
            evmNonceBefore: pendingNonce,
            reverseAuthority: {
              arbiter: metadata.arbiterAddress,
              lockTag: `0x${lockTag.toString(16).padStart(24, '0')}`,
              preparedAt: new Date().toISOString(),
              minimumExpiry: expiry.toString(),
              maximumExpiry: (expiry + 300n).toString(),
              valuation: {
                pricedAt: prices.fetchedAt,
                stableUsdMicros: stableCeiling.toString(),
                gasUsdMicros: gasCeiling.toString()
              }
            }
          };
          planEpochRoundTrip(reverse, BigInt(quote.tokenIn));
          Object.assign(state, reverse);
          await persist();
          await awaitMainnetLoopAuthorization(path, gatePath, activeSignal);
          if (failed) throw new Error('Epoch return authorization was blocked while awaiting upload');
          sender = createEpochEvmSender(state, {
            client: {
              getChainId: () => client.getChainId(),
              getTransactionCount: input => client.getTransactionCount(input),
              getBalance: input => client.getBalance(input),
              readTokenBalance: tokenBalance,
              readAllowance: () =>
                client.readContract({
                  address: token,
                  abi: erc20Abi,
                  functionName: 'allowance',
                  args: [evm.address, getAddress(state.evm.compact)]
                }),
              estimateGas: input => client.estimateGas(input),
              estimateFeesPerGas: () => client.estimateFeesPerGas(),
              sendRawTransaction: input => client.sendRawTransaction(input),
              waitForTransactionReceipt: input => client.waitForTransactionReceipt(input)
            },
            sign: transaction => evm.signTransaction({ ...transaction, type: 'eip1559' }),
            persist: saved => persistEpochEvmCheckpoint(saved, path, gatePath, activeSignal)
          });
        }
        return await sender.send(transaction, activeSignal);
      } catch (error) {
        failed = true;
        // RPC errors can include serialized signed bytes; keep only the sanitized one-line cause and the public journal.
        throw unresolvedSubmissionError(error);
      }
    }
  });
  const stopSolveFailure = observeEpochSolveFailure(wallet.page, path);
  try {
    // The compact Bridge exposes fixed-output Epoch; fullscreen Command Bridge does not.
    await wallet.page.goto(`chrome-extension://${wallet.extensionId}/sidepanel.html#/bridge/deposit`);
    await counterparty.start();
    const connection = counterparty.connectWithRetry(
      () =>
        wallet.page.evaluate(() => {
          const read = window.__TEST_APPKIT_CONNECT_URI__;
          if (!read) throw new Error('Missing mainnet AppKit connection hook');
          return read();
        }),
      () => wallet.page.evaluate(() => window.__TEST_APPKIT_STATE__?.().connected ?? false),
      { attempts: 3, backoffMs: 5000, sessionTimeoutMs: 45_000 }
    );
    await wallet.page.getByTestId('bridge-connect-wallet').click();
    await connection;
    const connected = await wallet.page.evaluate(() => window.__TEST_APPKIT_STATE__?.());
    if (!connected?.connected || connected.address?.toLowerCase() !== evm.address.toLowerCase())
      throw new Error('Epoch connected another EVM actor');
    const form = wallet.page.locator(BRIDGE_DEPOSIT_LAYER);
    await form.getByTestId('bridge-source-network').click();
    await wallet.page.getByTestId(`bridge-network-${evmChainSlug(state.evm.chainId)}`).click();
    await form.getByTestId('send-token-selector').click();
    await wallet.page.getByTestId(/^bridge-token-(?:EPOCH_USDC|CIRCLE_USDC)$/).click();
    await form.getByTestId('send-amount-input').fill(formatUnits(BigInt(state.reverseMinimum), 6));
    await form.getByTestId('send-amount-confirm').click();
    await expect(form.getByTestId('bridge-route-fast')).toBeEnabled({ timeout: 90_000 });
    await form.getByTestId('bridge-route-fast').click();
    await form.getByTestId('bridge-route-confirm').click();
    await form.getByTestId('bridge-deposit-review-confirm').click();
    await expect
      .poll(
        () => {
          if (failed) throw new Error('Epoch EVM request failed; inspect the public signed-hash journal');
          return state.transactions?.some(tx => tx.kind === 'deposit' && tx.feeWei !== undefined) ?? false;
        },
        { timeout: 600_000, intervals: [1000, 3000, 5000] }
      )
      .toBe(true);
    await settleEpochReturn(wallet, state, path, blocker, gatePath, signal);
  } catch (error) {
    state.phase = 'recovery-required';
    await persist();
    throw error;
  } finally {
    stopSolveFailure();
    await counterparty.stop();
  }
}

async function settleEpochReturn(
  wallet: GuardianAwareWalletPage,
  state: MainnetEpochCheckpoint,
  path: string,
  blocker: string,
  gatePath: string,
  signal: AbortSignal
): Promise<void> {
  if (state.consumeAuthority || state.returnMidenTxId)
    throw new Error('Original native claim may already have been released; do not retry');
  const account = getAddress(state.evm.account);
  const persist = async () => {
    state.updatedAt = new Date().toISOString();
    saveMainnetEpochCheckpoint(path, state);
  };
  const provider = epochReadOnlyProvider(state.allocatorUrl, state.evm.chainId, account);
  const rpc = new RpcClient(new Endpoint(getEnvironmentConfig().rpcUrl));
  let discoveredNoteId: string | undefined;
  await withEpochReturnStage('provider-note-readiness', path, () =>
    expect
      .poll(
        async () => {
          if (signal.aborted) throw new Error('Epoch return aborted');
          const status = await provider.sdk.getIntentStatus(provider.config, account, state.reverseNonce ?? '');
          if (!Array.isArray(status)) throw new Error('Invalid Epoch return status');
          const ids = new Set(
            status
              .filter(leg => leg.chainId === state.virtualChainId && ['success', 'completed'].includes(leg.status))
              .map(leg => Reflect.get(leg, 'midenNoteId'))
              .filter((id): id is string => typeof id === 'string' && isHash(id))
          );
          if (ids.size > 1) throw new Error('Ambiguous provider-correlated Epoch return notes');
          const candidate = [...ids][0];
          if (!candidate) return false;
          if (discoveredNoteId && candidate !== discoveredNoteId)
            throw new Error('Epoch return note identity changed while awaiting inclusion');
          discoveredNoteId = candidate;
          // Provider success can precede public RPC visibility; import only after the exact note is readable.
          const notes = await withRpcTimeout(
            () => rpc.getNotesById([NoteId.fromHex(candidate)]),
            'Epoch return inclusion',
            {
              retries: 0
            }
          );
          if (!notes.length) return false;
          if (notes.length !== 1 || notes[0]?.noteId.toString() !== candidate)
            throw new Error('Epoch return note is not recorded on the live chain');
          return true;
        },
        { timeout: 300_000, intervals: [5000, 10000, 15000] }
      )
      .toBe(true)
  );
  const noteId = discoveredNoteId;
  if (!noteId || !isHash(noteId)) throw new Error('Missing exact Epoch return note');
  await withEpochReturnStage('wallet-sync', path, () => wallet.triggerSync(true));
  const file = await withEpochReturnStage('note-import', path, () => exportPublicInputNote(wallet, noteId));
  const bytes = Buffer.from(file, 'hex');
  const amount = await withEpochReturnStage('note-inspection', path, async () =>
    inspectEpochReturnNote(state, noteId, bytes)
  );
  state.returnNoteId = noteId;
  await persist();
  const consume = await armMainnetConsumeAuthorization(wallet.page, {
    accountId: state.accountHex,
    noteId,
    canonicalSha256: mainnetConsumeRequestHash(bytes, true)
  });
  await wallet.navigateTo(ACTIVITY_PENDING_PATH);
  const current = (await readTransactionRowsWithBytes(wallet.page, 'consume')).filter(row =>
    row.noteIds?.includes(noteId ?? '')
  );
  if (!current.length)
    await wallet.page
      .locator(`[data-pending-note-id="${noteId}"]`)
      .getByRole('button', { name: /^Accept Transfer$/ })
      .click();
  let claim: TransactionRowSnapshot | undefined;
  await expect
    .poll(
      async () => {
        const rows = (await readTransactionRowsWithBytes(wallet.page, 'consume')).filter(row =>
          row.noteIds?.includes(noteId ?? '')
        );
        if (rows.length > 1) throw new Error('Ambiguous Epoch return claims');
        claim = rows[0];
        return claim?.status;
      },
      { timeout: 60_000 }
    )
    .toBe(TxStatus.Queued);
  if (!claim || claim.noteIds?.length !== 1) throw new Error('Epoch claim contains unrelated notes');
  assertNeverStartedBuilding(claim, 'before verified Epoch return claim release', TxStatus.Queued);
  const unexpected = (await readTransactionRows(wallet.page)).filter(
    row =>
      row.id !== claim?.id &&
      row.id !== blocker &&
      row.accountId &&
      canonicalMainnetLoopFaucet(row.accountId) === state.accountHex &&
      row.status === TxStatus.Queued
  );
  if (unexpected.length || signal.aborted) throw new Error('Epoch claim queue is unrelated or aborted');
  await releaseQueueBlocker(wallet.page, blocker);
  await releaseMainnetConsumeAuthorization(wallet.page, consume, {
    checkpointPath: path,
    gatePath: `${gatePath}.claim`,
    signal,
    persist: async authority => {
      state.consumeAuthority = authority;
      await persist();
    }
  });
  const receipt = await waitForTransactionRow(
    wallet.page,
    claim.id,
    row => row?.status === TxStatus.Completed || row?.status === TxStatus.Failed,
    { what: 'the exact Epoch return consume receipt', timeoutMs: 300_000 }
  );
  if (
    receipt.status !== TxStatus.Completed ||
    !receipt.transactionId ||
    !isHash(receipt.transactionId) ||
    receipt.feeAmount === undefined ||
    !/^(0|[1-9]\d*)$/.test(receipt.feeAmount) ||
    !receipt.feeFaucetId ||
    canonicalMainnetLoopFaucet(receipt.feeFaucetId) !== state.native.hex
  )
    throw new Error('Missing exact Epoch return fee receipt');
  state.returnMidenTxId = receipt.transactionId;
  state.reverseReceived = amount.toString();
  state.paidMidenFees = (BigInt(state.paidMidenFees) + BigInt(receipt.feeAmount)).toString();
  await finishEpochReturn(wallet, state, path);
}

async function finishEpochReturn(
  wallet: GuardianAwareWalletPage,
  state: MainnetEpochCheckpoint,
  path: string
): Promise<void> {
  if (!state.returnMidenTxId || !isHash(state.returnMidenTxId) || !state.reverseReceived || !state.consumeAuthority)
    throw new Error('Missing original actual native receipt; never infer it from recovered history');
  const account = getAddress(state.evm.account);
  const client = createPublicClient({
    chain: mainnetChain(state.evm.chainId),
    transport: http(mainnetRpc(state.evm.chainId), { retryCount: 0 })
  });
  const tokenBalance = () =>
    client.readContract({
      address: getAddress(state.evm.token),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [account]
    });
  const persist = async () => {
    state.updatedAt = new Date().toISOString();
    saveMainnetEpochCheckpoint(path, state);
  };
  await wallet.refreshBalancesLanded(90_000);
  const native = await vaultBalanceByFaucetId(wallet.page, state.native.faucetId);
  const evmToken = await tokenBalance();
  const evmNative = await client.getBalance({ address: account });
  state.after = { native: native.toString(), evmToken: evmToken.toString(), evmNative: evmNative.toString() };
  const valuation = state.reverseAuthority?.valuation;
  state.realizedCostUsdMicros = realizedMainnetLoopLoss([
    {
      identity: `miden:${state.native.hex}`,
      decimals: 6,
      usdMicros: BigInt(valuation?.stableUsdMicros ?? state.native.usdMicros),
      before: BigInt(state.native.balance),
      after: native
    },
    {
      identity: `evm:${state.evm.chainId}:${state.evm.token.toLowerCase()}`,
      decimals: 6,
      usdMicros: BigInt(valuation?.stableUsdMicros ?? state.evm.tokenUsdMicros),
      before: BigInt(state.evm.tokenBalance),
      after: evmToken
    },
    {
      identity: `evm:${state.evm.chainId}:native`,
      decimals: 18,
      usdMicros: BigInt(valuation?.gasUsdMicros ?? state.evm.nativeUsdMicros),
      before: BigInt(state.evm.nativeBalance),
      after: evmNative
    }
  ]).toString();
  state.phase = 'complete';
  await persist();
}

const isAbsent = (error: unknown, type: new (...args: never[]) => Error) =>
  error instanceof BaseError && !!error.walk(inner => inner instanceof type);

/** Reconcile already signed transactions; this path has no EVM signer or broadcast operation. */
export async function recoverEpochReturn(
  wallet: GuardianAwareWalletPage,
  state: MainnetEpochCheckpoint,
  path: string,
  gatePath: string,
  signal: AbortSignal
): Promise<void> {
  if (!state.transactions?.length || (await wallet.getAccountAddress()) !== state.account)
    throw new Error('Epoch return recovery requires an unresolved original signed journal');
  const client = createPublicClient({
    chain: mainnetChain(state.evm.chainId),
    transport: http(mainnetRpc(state.evm.chainId), { retryCount: 0 })
  });
  const persist = async () => {
    state.updatedAt = new Date().toISOString();
    saveMainnetEpochCheckpoint(path, state);
  };
  const closeUnminedDeposit = async (approvals: EpochEvmRecoveryEvidence[], depositHash: Hex): Promise<boolean> => {
    const journal = state.transactions ?? [];
    // Approvals must still reconcile against the original authority, exactly as in a normal recovery.
    const approved = { ...state, transactions: journal.slice(0, -1) };
    reconcileEpochEvmReceipts(approved, approvals);
    const account = getAddress(state.evm.account);
    const provider = epochReadOnlyProvider(state.allocatorUrl, state.virtualChainId, account);
    await wallet.refreshBalancesLanded(90_000);
    const tokenBalance = await client.readContract({
      address: getAddress(state.evm.token),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [account]
    });
    const nativeBalance = await client.getBalance({ address: account });
    const nativeVault = await vaultBalanceByFaucetId(wallet.page, state.native.faucetId);
    const reverseStatus = await provider.sdk.getIntentStatus(provider.config, account, state.reverseNonce ?? '');
    // Last reads before the decision: a deposit mined during the reads above must be seen here.
    const depositTransaction = await client.getTransaction({ hash: depositHash }).catch(error => {
      if (isAbsent(error, TransactionNotFoundError)) return undefined;
      throw error;
    });
    const depositReceipt = await client.getTransactionReceipt({ hash: depositHash }).catch(error => {
      if (isAbsent(error, TransactionReceiptNotFoundError)) return undefined;
      throw error;
    });
    const latestNonce = await client.getTransactionCount({ address: account, blockTag: 'latest' });
    const pendingNonce = await client.getTransactionCount({ address: account, blockTag: 'pending' });
    return closeEpochUnminedDeposit(
      state,
      { transactions: approved.transactions, paidEvmFees: approved.paidEvmFees },
      {
        depositTransaction,
        depositReceipt,
        latestNonce,
        pendingNonce,
        tokenBalance,
        nativeBalance,
        nativeVault,
        reverseStatus
      }
    );
  };
  try {
    if ((await client.getChainId()) !== state.evm.chainId) throw new Error('Epoch recovery RPC chain changed');
    const evidence: EpochEvmRecoveryEvidence[] = [];
    const last = state.transactions.length - 1;
    for (const [index, entry] of state.transactions.entries()) {
      if (signal.aborted) throw new Error('Epoch recovery aborted');
      const hash = entry.hash;
      if (!hash || !isHash(hash)) throw new Error('Unknown Epoch submission hash; never retry funding');
      let transaction: Awaited<ReturnType<typeof client.getTransaction>>;
      try {
        transaction = await client.getTransaction({ hash });
      } catch (error) {
        // Only the final journaled deposit may be absent, and only a read-only closure may resolve it.
        if (index !== last || entry.kind !== 'deposit' || !isAbsent(error, TransactionNotFoundError)) throw error;
        if (await closeUnminedDeposit(evidence, hash)) return await persist();
        throw error;
      }
      evidence.push({ transaction, receipt: await client.getTransactionReceipt({ hash }) });
    }
    const confirmed = reconcileEpochEvmReceipts(state, evidence);
    await persist();
    if (!confirmed) throw new Error('No successful original Epoch deposit; fees recorded, further signing blocked');
    if (state.returnMidenTxId) {
      await finishEpochReturn(wallet, state, path);
    } else {
      const blocker = await plantQueueBlocker(wallet.page);
      await settleEpochReturn(wallet, state, path, blocker, gatePath, signal);
    }
  } catch (error) {
    state.phase = 'recovery-required';
    await persist();
    throw error;
  }
}

/** Refund-only: consumes the original matured collateral, never creates another provider deposit. */
export async function runEpochRefund(
  wallet: GuardianAwareWalletPage,
  state: MainnetEpochCheckpoint,
  path: string,
  gatePath: string,
  signal: AbortSignal
): Promise<void> {
  if (
    !state.forwardNoteId ||
    !state.forwardAuthority ||
    state.forwardReceived ||
    state.transactions?.length ||
    (await wallet.getAccountAddress()) !== state.account
  )
    throw new Error('Epoch refund requires original unresolved collateral only');
  if (state.returnMidenTxId) {
    if (!isHash(state.returnMidenTxId) || !state.consumeAuthority || state.returnNoteId !== state.forwardNoteId)
      throw new Error('Missing original actual collateral refund receipt');
    await finishEpochRefund(wallet, state, path);
    return;
  }
  if (state.consumeAuthority) throw new Error('Original refund authorization has an unknown outcome; never retry');
  const noteId = state.forwardNoteId;
  const client = createPublicClient({
    chain: mainnetChain(state.evm.chainId),
    transport: http(mainnetRpc(state.evm.chainId), { retryCount: 0 })
  });
  const account = getAddress(state.evm.account);
  const tokenBalance = () =>
    client.readContract({
      address: getAddress(state.evm.token),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [account]
    });
  if (
    (await tokenBalance()) !== BigInt(state.evm.tokenBalance) ||
    (await client.getBalance({ address: account })) !== BigInt(state.evm.nativeBalance)
  )
    throw new Error('Epoch collateral may have settled or EVM assets changed; refund is not safe');
  const blocker = await plantQueueBlocker(wallet.page);
  const persist = async () => {
    state.updatedAt = new Date().toISOString();
    saveMainnetEpochCheckpoint(path, state);
  };
  try {
    await wallet.triggerSync(true);
    const file = await exportPublicInputNote(wallet, noteId);
    const bytes = Buffer.from(file, 'hex');
    const amount = inspectEpochRefundNote(state, bytes, await readMainnetMidenBlock(getEnvironmentConfig().rpcUrl));
    const rows = await readTransactionRowsWithBytes(wallet.page, 'bridged-send');
    const minted = rows.filter(row => row.outputNoteIds?.includes(noteId) && row.status === TxStatus.Completed);
    if (state.paidMidenFees === '0') {
      if (
        minted.length !== 1 ||
        minted[0]?.feeAmount === undefined ||
        !minted[0].feeFaucetId ||
        canonicalMainnetLoopFaucet(minted[0].feeFaucetId) !== state.native.hex ||
        !/^(0|[1-9]\d*)$/.test(minted[0].feeAmount)
      )
        throw new Error('Missing actual original collateral fee evidence; do not estimate it from a vault delta');
      state.paidMidenFees = minted[0].feeAmount;
      if (minted[0].transactionId) state.forwardMidenTxId = minted[0].transactionId;
    }
    const before = await vaultBalanceByFaucetId(wallet.page, state.native.faucetId);
    if (before !== BigInt(state.native.balance) - amount - BigInt(state.paidMidenFees))
      throw new Error('Epoch refund portfolio differs from its original receipts');
    state.phase = 'recovery-required';
    state.returnNoteId = noteId;
    await persist();
    const consume = await armMainnetConsumeAuthorization(wallet.page, {
      accountId: state.accountHex,
      noteId,
      canonicalSha256: mainnetConsumeRequestHash(bytes, true)
    });
    await wallet.navigateTo(ACTIVITY_PENDING_PATH);
    await wallet.page
      .locator(`[data-pending-note-id="${noteId}"]`)
      .getByRole('button', { name: /^Accept Transfer$/ })
      .click();
    let claim: TransactionRowSnapshot | undefined;
    await expect
      .poll(
        async () => {
          const matches = (await readTransactionRowsWithBytes(wallet.page, 'consume')).filter(row =>
            row.noteIds?.includes(noteId)
          );
          if (matches.length > 1) throw new Error('Ambiguous Epoch collateral refund rows');
          claim = matches[0];
          return claim?.status;
        },
        { timeout: 60_000 }
      )
      .toBe(TxStatus.Queued);
    if (!claim || claim.noteIds?.length !== 1) throw new Error('Epoch refund contains unrelated inputs');
    assertNeverStartedBuilding(claim, 'before original Epoch refund release', TxStatus.Queued);
    const other = (await readTransactionRows(wallet.page)).filter(
      row =>
        row.id !== claim?.id &&
        row.id !== blocker &&
        row.accountId &&
        canonicalMainnetLoopFaucet(row.accountId) === state.accountHex &&
        row.status === TxStatus.Queued
    );
    if (other.length || signal.aborted) throw new Error('Epoch refund queue is unrelated or aborted');
    await releaseQueueBlocker(wallet.page, blocker);
    await releaseMainnetConsumeAuthorization(wallet.page, consume, {
      checkpointPath: path,
      gatePath,
      signal,
      persist: async authority => {
        state.consumeAuthority = authority;
        await persist();
      }
    });
    const receipt = await waitForTransactionRow(
      wallet.page,
      claim.id,
      row => row?.status === TxStatus.Completed || row?.status === TxStatus.Failed,
      { what: 'original Epoch collateral refund receipt', timeoutMs: 300_000 }
    );
    if (
      receipt.status !== TxStatus.Completed ||
      !receipt.transactionId ||
      !isHash(receipt.transactionId) ||
      receipt.feeAmount === undefined ||
      !/^(0|[1-9]\d*)$/.test(receipt.feeAmount) ||
      !receipt.feeFaucetId ||
      canonicalMainnetLoopFaucet(receipt.feeFaucetId) !== state.native.hex
    )
      throw new Error('Missing actual Epoch refund fee receipt');
    state.paidMidenFees = (BigInt(state.paidMidenFees) + BigInt(receipt.feeAmount)).toString();
    state.returnMidenTxId = receipt.transactionId;
    await finishEpochRefund(wallet, state, path);
  } catch (error) {
    state.phase = 'recovery-required';
    await persist();
    throw error;
  }
}

async function finishEpochRefund(
  wallet: GuardianAwareWalletPage,
  state: MainnetEpochCheckpoint,
  path: string
): Promise<void> {
  const account = getAddress(state.evm.account);
  const client = createPublicClient({
    chain: mainnetChain(state.evm.chainId),
    transport: http(mainnetRpc(state.evm.chainId), { retryCount: 0 })
  });
  const tokenBalance = () =>
    client.readContract({
      address: getAddress(state.evm.token),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [account]
    });
  const persist = async () => {
    state.updatedAt = new Date().toISOString();
    saveMainnetEpochCheckpoint(path, state);
  };
  await wallet.refreshBalancesLanded(90_000);
  const native = await vaultBalanceByFaucetId(wallet.page, state.native.faucetId);
  const evmToken = await tokenBalance();
  const evmNative = await client.getBalance({ address: account });
  if (
    native !== BigInt(state.native.balance) - BigInt(state.paidMidenFees) ||
    evmToken !== BigInt(state.evm.tokenBalance) ||
    evmNative !== BigInt(state.evm.nativeBalance)
  )
    throw new Error('Epoch refund does not equal original principal minus actual fees');
  state.after = { native: native.toString(), evmToken: evmToken.toString(), evmNative: evmNative.toString() };
  state.realizedCostUsdMicros = realizedMainnetLoopLoss([
    {
      identity: `miden:${state.native.hex}`,
      decimals: 6,
      usdMicros: BigInt(state.native.usdMicros),
      before: BigInt(state.native.balance),
      after: native
    }
  ]).toString();
  if (BigInt(state.realizedCostUsdMicros) > BigInt(state.lossBudgetUsdMicros))
    throw new Error('Epoch refund exceeds original loss allowance');
  state.phase = 'cancelled';
  await persist();
}
