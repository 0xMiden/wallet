import {
  FeltArray,
  FungibleAsset,
  NetworkAccountTarget,
  Note,
  NoteArray,
  NoteAssets,
  NoteAttachment,
  NoteAttachmentScheme,
  NoteExecutionHint,
  NoteMetadata,
  NoteRecipient,
  NoteScript,
  NoteStorage,
  NoteTag,
  NoteType,
  TransactionRequestBuilder,
  Word
} from '@miden-sdk/miden-sdk/lazy';
import { parseUnits } from 'viem';

import { assertReviewedBridge } from 'lib/bridge/core/review';
import { configKey } from 'lib/bridge/core/routes';
import type { SubmissionChecks } from 'lib/bridge/core/submission';
import {
  bridgeRequestHash,
  captureBridgeWalletScope,
  findAdmittedBridgeOperation,
  type BridgeOperationInput
} from 'lib/bridge/operation';
import { quoteXReserveWithdrawal, readXReserveWithdrawalQuote } from 'lib/bridge/providers/xreserve/withdrawal-quote';
import { midenClientProxy } from 'lib/miden/back/miden-client-proxy';
import type { IMarketDepositExtraInputs, IUsdcxNetworkFeeBudget } from 'lib/miden/db/types';
import {
  accountRefToSdk,
  getBech32AddressFromAccountId,
  randomFeeSalt,
  sameWalletAccountId
} from 'lib/miden/sdk/helpers';
import { assertWasmHoldCurrent, withWasmClientLock } from 'lib/miden/sdk/miden-client';
import { soleOwnOutputNoteId } from 'lib/miden/sdk/own-output-request';
import type { SpendingLimitAuthorization } from 'lib/miden/spending-limits/types';
import { initiateBridgedSendTransaction } from 'lib/miden/transaction/initiate';
import { getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { getNativeAssetId, getVerificationBaseFeeSync } from 'lib/miden-chain/native-asset';
import { withRpcTimeout } from 'lib/miden-chain/rpc-timeout';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { awaitWithAbort, throwIfAborted } from 'lib/shared/abort';

import {
  getUsdcxDestination,
  USDCX_BURN_TAG,
  USDCX_BURN_WITHDRAWAL_ATTACHMENT_SCHEME,
  USDCX_MIN_BURN,
  USDCX_MIN_BURN_SLOT
} from './constant';
import { readWithOwnRpcClient } from './rpc-client';
import { isCurrentUsdcxFeeBudget } from './sponsorship';
import {
  canFundUsdcxBurn,
  encodeBurnWithdrawal,
  isSepoliaWithdrawal,
  parseUsdcxAmount,
  sepoliaQuoteDeadline,
  USDCX_BURN_CHECK_THRESHOLD,
  isUsdcxDestinationChain,
  requireUsdcxFaucetId,
  UsdcxBurnError,
  validateUsdcxWithdrawal
} from './withdrawal';

const ARBITRUM_CIRCLE_DOMAIN = 3;
const BASE_CIRCLE_DOMAIN = 6;

const pendingMinimumReads = new Map<string, { promise: Promise<bigint | undefined>; waiters: number }>();

function readOnChainMinimumBurn(faucetId: string, signal?: AbortSignal): Promise<bigint | undefined> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const rpcUrl = getEffectiveRpcUrl();
  const key = `${rpcUrl}:${faucetId}`;
  let entry = pendingMinimumReads.get(key);
  if (!entry) {
    const active: { promise: Promise<bigint | undefined>; waiters: number } = {
      promise: Promise.resolve(undefined),
      waiters: 0
    };
    const deleteActive = () => {
      if (pendingMinimumReads.get(key) === active) pendingMinimumReads.delete(key);
    };
    active.promise = new Promise<bigint | undefined>((resolve, reject) => {
      const runAttempt = (attempt: number) => {
        let settled = false;
        let resolvedProof: { free?: () => void } | undefined;
        withRpcTimeout(
          () =>
            readWithOwnRpcClient(rpc => rpc.getAccountProof(accountRefToSdk(faucetId)), rpcUrl).then(proof => {
              if (settled) {
                try {
                  (proof as { free?: () => void } | undefined)?.free?.();
                } catch {}
              } else {
                resolvedProof = proof as { free?: () => void } | undefined;
              }
              return proof;
            }),
          'usdcx minimum burn',
          { retries: 0 }
        ).then(
          proof => {
            settled = true;
            deleteActive();
            try {
              resolve(proof.getStorageSlotValue(USDCX_MIN_BURN_SLOT)?.toFelts()[0]?.asInt());
            } catch (err) {
              reject(err);
            } finally {
              try {
                (proof as { free?: () => void } | undefined)?.free?.();
              } catch {}
            }
          },
          err => {
            settled = true;
            try {
              resolvedProof?.free?.();
            } catch {}
            if (attempt === 0 && active.waiters > 0) {
              runAttempt(1);
              return;
            }
            // Clear synchronously before rejecting so callers in the same microtask turn start a fresh read.
            deleteActive();
            reject(err);
          }
        );
      };
      runAttempt(0);
    });
    void active.promise.catch(() => {});
    entry = active;
    pendingMinimumReads.set(key, entry);
  }
  const active = entry;
  active.waiters += 1;
  return new Promise<bigint | undefined>((resolve, reject) => {
    let done = false;
    const finish = (cb: () => void) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      active.waiters -= 1;
      cb();
    };
    const onAbort = () => finish(() => reject(signal?.reason));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    active.promise.then(
      value => finish(() => resolve(value)),
      err => finish(() => reject(err))
    );
  });
}

/**
 * Read the faucet minimum from its account proof. Review can display the wallet minimum during a failed read.
 */
export async function readUsdcxMinimumBurn({
  requireProof = false,
  signal
}: { requireProof?: boolean; signal?: AbortSignal } = {}): Promise<bigint> {
  signal?.throwIfAborted();
  let onChain: bigint | undefined;
  try {
    onChain = await readOnChainMinimumBurn(requireUsdcxFaucetId(), signal);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    console.warn('USDCx minimum burn read failed');
  }
  signal?.throwIfAborted();
  if (requireProof && onChain === undefined) throw new UsdcxBurnError('usdcxBurnMinimumUnavailable');
  return onChain !== undefined && onChain > USDCX_MIN_BURN ? onChain : USDCX_MIN_BURN;
}

/** Build a burn request from local SDK objects, following the `XReserveBurnNote` factory of miden-usdcx 0.17.1. */
export function buildUsdcxBurnRequest(
  sender: string,
  amount: bigint,
  destinationAddress: string,
  destinationDomain: number
) {
  if (amount <= 0n) throw new UsdcxBurnError('usdcxInvalidAmount');
  const asset = new FungibleAsset(accountRefToSdk(requireUsdcxFaucetId()), amount);
  const storage = new NoteStorage(new FeltArray([...asset.vaultKey().toFelts(), ...asset.intoWord().toFelts()]));
  const recipient = NoteRecipient.fromScript(NoteScript.burn(), storage);
  const metadata = new NoteMetadata(accountRefToSdk(sender), NoteType.Public, new NoteTag(USDCX_BURN_TAG));
  const payload = encodeBurnWithdrawal(destinationAddress, destinationDomain);
  const words = [0, 4, 8].map(i => new Word(new BigUint64Array(payload.slice(i, i + 4))));
  const withdrawal = NoteAttachment.fromWords(new NoteAttachmentScheme(USDCX_BURN_WITHDRAWAL_ATTACHMENT_SCHEME), words);
  // The factory routes with the `Always` hint; the note id commits to the attachment.
  const routing = new NetworkAccountTarget(
    accountRefToSdk(requireUsdcxFaucetId()),
    NoteExecutionHint.always()
  ).toAttachment();
  const note = Note.withAttachments(new NoteAssets([asset]), metadata, recipient, [routing, withdrawal]);
  const request = new TransactionRequestBuilder()
    .withOwnOutputNotes(new NoteArray([note]))
    .withFeeConversionSalt(randomFeeSalt())
    .build();
  // The burn is tracked by this id and signing may create only this note, so both read it from the request itself.
  return { burnNoteId: soleOwnOutputNoteId(request), requestBytes: request.serialize() };
}

// Re-read the local SDK vault, independent of the displayed balance. Never sync or request a quote under this lock.
async function assertBurnFunds(accountId: string, amount: bigint, budget: IUsdcxNetworkFeeBudget): Promise<void> {
  await withWasmClientLock(
    async hold => {
      const account = await midenClientProxy.getAccount(accountId);
      assertWasmHoldCurrent(hold, 'USDCx burn balance');
      if (!account || !sameWalletAccountId(getBech32AddressFromAccountId(account.id()), accountId))
        throw new UsdcxBurnError('amountMustBeLessThanBalance');
      const native = account
        .vault()
        .fungibleAssets()
        .find(asset => sameWalletAccountId(getBech32AddressFromAccountId(asset.faucetId()), budget.faucetId));
      if (!canFundUsdcxBurn(native?.amount(), amount, budget, getVerificationBaseFeeSync()))
        throw new UsdcxBurnError('amountMustBeLessThanBalance');
    },
    { label: 'usdcx-burn-balance' }
  );
}

// A serialized review, even with a caller-provided digest and deadline, cannot grant admission.
// Only the exact operation and request constructed below can consume this one-shot guard.
const admissions = new WeakMap<BridgeOperationInput, { bytes: Uint8Array; check: () => void }>();

export function takeSepoliaAdmission(operation: BridgeOperationInput, bytes: Uint8Array, noteId: string): () => void {
  const admission = admissions.get(operation);
  admissions.delete(operation);
  if (
    !admission ||
    admission.bytes !== bytes ||
    operation.sepoliaBurn?.noteId !== noteId ||
    operation.sepoliaBurn.requestHash !== bridgeRequestHash(bytes)
  )
    throw new UsdcxBurnError('usdcxPayoutQuoteUnavailable');
  return admission.check;
}

export async function initiateUsdcxBurn(args: {
  senderPublicKey: string;
  faucetId: string;
  amount: bigint;
  destinationAddress: string;
  destinationChainId: number;
  networkFeeBudget: IUsdcxNetworkFeeBudget;
  spendingLimitAuthorization?: SpendingLimitAuthorization;
  operation?: BridgeOperationInput;
  checks?: SubmissionChecks;
  signal?: AbortSignal;
  marketDeposit?: IMarketDepositExtraInputs;
  shieldFunding?: true;
}): Promise<string> {
  const {
    senderPublicKey,
    faucetId,
    amount,
    destinationAddress,
    destinationChainId,
    spendingLimitAuthorization,
    signal
  } = args;
  throwIfAborted(signal);
  const reviewed = args.networkFeeBudget;
  const networkFeeBudget = reviewed && {
    faucetId: reviewed.faucetId,
    maxAmount: reviewed.maxAmount,
    scope: reviewed.scope
  };
  const operation = args.operation && structuredClone(args.operation);
  const originalScope = captureBridgeWalletScope();
  if (operation) {
    const existing = await awaitWithAbort(findAdmittedBridgeOperation(operation), signal);
    if (existing) return existing.id;
  }
  const sepolia = isSepoliaWithdrawal(destinationChainId);
  if (sepolia && (!operation || !args.checks?.assertSessionCurrent))
    throw new UsdcxBurnError('usdcxPayoutQuoteUnavailable');
  const wallet = sepolia ? (await import('lib/store')).useWalletStore : undefined;
  const unlockId = wallet?.getState().unlockId;
  const assertUnlock = () => {
    if (sepolia && (!unlockId || wallet?.getState().unlockId !== unlockId))
      throw new UsdcxBurnError('usdcxPayoutQuoteUnavailable');
  };
  const assertCurrent = async () => {
    assertUnlock();
    if (!operation) return;
    if (!args.checks) throw new Error('Circle live review unavailable');
    const live = await awaitWithAbort(args.checks.readCurrent(), signal);
    const { route } = operation.review;
    const current = getBridgeConfigSnapshot();
    const chain = route.recovery.config.supportedEvmChains[route.destination.network];
    if (
      route.provider !== 'xreserve' ||
      route.mode !== 'send' ||
      route.source.kind !== 'miden' ||
      chain?.chainId !== destinationChainId ||
      (sepolia
        ? parseUsdcxAmount(operation.review.amount)
        : parseUnits(operation.review.amount, route.source.decimals)) !== amount ||
      !sameWalletAccountId(route.source.faucetId, faucetId) ||
      !sameWalletAccountId(operation.review.accounts.midenAccount, senderPublicKey) ||
      operation.review.accounts.evmAddress.toLowerCase() !== destinationAddress.toLowerCase() ||
      configKey(networkFeeBudget) !== configKey(operation.review.networkFeeBudget) ||
      configKey(originalScope) !== configKey(captureBridgeWalletScope()) ||
      current.status !== 'ready' ||
      configKey([current.network, current.config, current.derived]) !==
        configKey([route.recovery.network, route.recovery.config, route.recovery.derived])
    )
      throw new Error('Circle burn review changed');
    assertReviewedBridge(operation.review, live, args.checks.now());
    assertUnlock();
    if (sepolia) args.checks.assertSessionCurrent?.();
  };
  await assertCurrent();
  const destination = getUsdcxDestination(destinationChainId);
  // Resolve the native asset so the checks below read a known faucet id.
  await awaitWithAbort(getNativeAssetId(), signal);
  if (!isCurrentUsdcxFeeBudget(networkFeeBudget)) throw new UsdcxBurnError('usdcxBurnFeeUnavailable');
  const { domain } = destination;
  if (sepolia) validateUsdcxWithdrawal(faucetId, destinationChainId, amount);
  const smallBurn = amount < USDCX_BURN_CHECK_THRESHOLD;
  const minimum = await awaitWithAbort(readUsdcxMinimumBurn({ requireProof: smallBurn, signal }), signal);
  validateUsdcxWithdrawal(faucetId, destinationChainId, amount, minimum);
  await assertCurrent();
  let expiresAt: number | undefined;
  if (operation) {
    const { review } = operation;
    const fresh = await awaitWithAbort(
      quoteXReserveWithdrawal({ route: review.route, amount: review.amount, ...review.accounts }, signal),
      signal
    );
    if (sepolia) {
      const now = Date.now();
      expiresAt = Math.min(sepoliaQuoteDeadline(review.quote, amount, now), sepoliaQuoteDeadline(fresh, amount, now));
    }
    if (!review.quote || fresh.received !== review.quote.received || fresh.fee !== review.quote.fee)
      throw new Error('Circle withdrawal estimate changed');
  } else if (smallBurn && (domain === ARBITRUM_CIRCLE_DOMAIN || domain === BASE_CIRCLE_DOMAIN)) {
    try {
      await awaitWithAbort(
        readXReserveWithdrawalQuote({
          amount,
          faucetId,
          midenAccount: senderPublicKey,
          evmAddress: destinationAddress,
          destination,
          signal
        }),
        signal
      );
    } catch (err) {
      throwIfAborted(signal);
      if (err instanceof Error && err.name === 'AbortError') throw err;
      throw new UsdcxBurnError('usdcxPayoutQuoteUnavailable');
    }
    const current = getUsdcxDestination(destinationChainId);
    if (!isUsdcxDestinationChain(destinationChainId) || current.domain !== domain || current.usdc !== destination.usdc)
      throw new UsdcxBurnError('usdcxInvalidDestination');
  }
  await assertCurrent();
  if (!isCurrentUsdcxFeeBudget(networkFeeBudget)) throw new UsdcxBurnError('usdcxBurnFeeUnavailable');
  const assertSessionCurrent = () => {
    throwIfAborted(signal);
    assertUnlock();
    args.checks?.assertSessionCurrent?.();
    if (
      expiresAt === undefined ||
      Date.now() >= expiresAt ||
      !isCurrentUsdcxFeeBudget(networkFeeBudget) ||
      configKey(originalScope) !== configKey(captureBridgeWalletScope())
    )
      throw new UsdcxBurnError('usdcxPayoutQuoteUnavailable');
  };
  if (sepolia) {
    await awaitWithAbort(assertBurnFunds(senderPublicKey, amount, networkFeeBudget), signal);
    await assertCurrent();
    assertSessionCurrent();
  }
  const built = buildUsdcxBurnRequest(senderPublicKey, amount, destinationAddress, domain);
  const faucetBech32 = getBech32AddressFromAccountId(accountRefToSdk(requireUsdcxFaucetId()));
  throwIfAborted(signal);
  if (sepolia) {
    if (!operation || !unlockId || expiresAt === undefined) throw new UsdcxBurnError('usdcxPayoutQuoteUnavailable');
    admissions.set(operation, { bytes: built.requestBytes, check: assertSessionCurrent });
    operation.sepoliaBurn = {
      unlockId,
      noteId: built.burnNoteId,
      requestHash: bridgeRequestHash(built.requestBytes),
      expiresAt
    };
  }
  const argsToInitiate = [
    senderPublicKey,
    amount,
    faucetBech32,
    destinationAddress,
    destinationChainId,
    'usdcx',
    built.burnNoteId,
    built.requestBytes,
    true,
    undefined,
    spendingLimitAuthorization,
    undefined,
    {
      noteId: built.burnNoteId,
      destinationDomain: domain,
      phase: 'pending' as const,
      networkFeeBudget,
      sourceNetwork: originalScope.network
    },
    undefined,
    undefined,
    operation
  ] as const;
  if (args.marketDeposit !== undefined || args.shieldFunding !== undefined) {
    return initiateBridgedSendTransaction(...argsToInitiate, undefined, args.marketDeposit, args.shieldFunding);
  }
  return initiateBridgedSendTransaction(...argsToInitiate);
}
