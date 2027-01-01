import { EpochIntentSDK, TaskType, ActionType, type IntentTransactionStatus } from '@epoch-protocol/epoch-intents-sdk';
import { v4 } from 'uuid';
import { type Address, getAddress } from 'viem';

import {
  findPendingBridgeInByEarnWithdrawTxId,
  initiateEarnWithdrawTransaction,
  registerPendingBridgeIn,
  resolveBridgeInNoteId,
  updateEarnWithdrawPhase,
  prepareEarnWithdrawExecution,
  markEarnWithdrawNotSent,
  markEarnWithdrawAccepted
} from 'lib/miden/activity';
import { readTransactionIndexChunks, typeIndexSpecs } from 'lib/miden/db/index-query';
import {
  ITransactionStatus,
  type IBridgeInInfo,
  type IEarnWithdrawExtraInputs,
  type IEarnWithdrawPreparedExecution,
  type ITransaction
} from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { getNativeAssetId } from 'lib/miden-chain/native-asset';
import { getEpochAllocatorUrl } from 'lib/remote-config/values';

import { normalizeMidenIdToHex } from './bridge';
import { epochChain } from './client';
import { MIDEN_DESTINATION_CHAIN_ID } from './config';
import { resolveEarnIntentOutcome } from './earn';
import { type EarnSubmissionContext, tryWithEarnSubmissionLock, withEarnSubmissionLock } from './earn-submission-lock';
import {
  earnWithdrawalRetryKind,
  earnWithdrawExecutionIdentity,
  hasEarnWithdrawRecoveryWork,
  selectEarnWithdrawPreparedExecution,
  validateEarnWithdrawPreparedExecution
} from './earn-withdraw-policy';
import {
  assertWithdrawalReviewCurrent,
  assertWithdrawalReviewContext,
  extendWithdrawalReview,
  assertWithdrawalAllocations,
  quoteEarnWithdrawal,
  type EarnWithdrawalQuote
} from './earn-withdraw-quote';
import { buildVaultEvmWalletClient, assertVaultEvmAccountCurrent } from './evm-account';
import { isEvmAddress } from './evm-address';
import {
  earnWithdrawPollKey,
  effectiveWithdrawAttemptId,
  isEarnWithdrawalStale,
  matchesEarnWithdrawIntent,
  type ExpectedEarnWithdrawIntent
} from './intent-key';
import { readEpochIntentStatus } from './intent-status';
import { startIntentPoll } from './poll-registry';
import { fetchEarnPositions } from './positions';
import { getEpochReadOnlySdk, ensureEpochSmartAccount } from './sdk';
import { withdrawalAmount } from './withdraw-amount';

/** Non-terminal `earn-withdraw` phases the reconciler resumes; terminal ones are skipped. */
const NON_TERMINAL_WITHDRAW_PHASES = new Set(['redeeming', 'delivering']);
const WITHDRAW_BALANCE_MAX_AGE_MS = 5_000;

/** Shown when a restored row is refused: its EVM owner and amount are unverified. */
const RESTORED_WITHDRAW_UNVERIFIABLE = 'Restored from a backup - this withdrawal could not be verified.';

/** The review screen translates these refusal keys; a saved row error and an Activity retry show the sentence. */
const REFUSAL_SENTENCES = new Map([
  ['earnWithdrawRefresh', 'The balance or quote changed - start a new withdrawal to review it again.'],
  ['earnPositionsUnavailable', "Couldn't check your balance with Epoch - try again."],
  ['earnWithdrawQuoteUnavailable', 'A withdrawal quote is unavailable for this amount - try again later.'],
  ['earnWithdrawAboveAvailable', 'The withdrawal amount is above the available balance - start a new withdrawal.'],
  ['earnWithdrawPositive', 'The withdrawal amount must be greater than zero.'],
  ['earnWithdrawPrecision', 'The withdrawal amount has more decimal places than the token supports.'],
  ['earnWithdrawInProgress', 'Another withdrawal from this position is still in progress - wait for it to finish.']
]);

export interface GaslessEarnWithdrawalArgs {
  midenAccountPublicKey: string;
  evmAddress: string;
  marketUid: string;
  underlyingAddress: string;
  underlyingSymbol: string;
  /** Human-decimal withdrawable amount returned by the positions API. */
  amount: string;
  underlyingDecimals: number;
  allocatorUrl?: string;
  /** Required by the amount-entry UI; legacy persisted retries retain their original execution. */
  review?: EarnWithdrawalQuote;
  /** Called when the wallet saves the tracking row and can show the withdrawal status. */
  onRowCreated?: (txId: string) => void;
  /**
   * The protocol string a deposit hashes. Unresolved (no listing, catalogue field, or local deposit)
   * the withdrawal is refused before a row, a smart-account setup, or a signature.
   */
  protocol?: '1delta' | 'dummy-lending';
  /** Source chain. Omitted, it is the chain in `marketUid`. */
  chainId?: number;
}

export interface GaslessEarnWithdrawalResult {
  /** id of the tracking `earn-withdraw` row created for this withdrawal. */
  txId: string;
  /** Epoch intent nonce driving delivery polling. */
  nonce: string;
  gaslessUsed: boolean;
}

interface GaslessEarnWithdrawalDeps {
  sdk?: EpochIntentSDK;
  prepareExecution?: typeof prepareEarnWithdrawExecution;
  markNotSent?: typeof markEarnWithdrawNotSent;
  markAccepted?: typeof markEarnWithdrawAccepted;
  ensureSmartAccount?: typeof ensureEpochSmartAccount;
  extendReview?: typeof extendWithdrawalReview;
  registerBridgeIn?: typeof registerPendingBridgeIn;
  initiateRow?: typeof initiateEarnWithdrawTransaction;
  updatePhase?: typeof updateEarnWithdrawPhase;
  /** Injectable delivery poller (tests pass a no-op). */
  startDeliveryPoll?: typeof pollEarnWithdrawDelivery;
  withSubmissionLock?: typeof withEarnSubmissionLock;
}

function asAddress(value: string, label: string): Address {
  if (!isEvmAddress(value)) throw new Error(`${label} is not a valid EVM address.`);
  return value;
}

/** A persisted retry keeps the old parser's reading of its saved amount: trimmed, with digits past the scale cut. */
function parseWithdrawAmount(value: string, decimals: number, persisted: boolean): bigint {
  const legacy = persisted ? /^(\d+)(?:\.(\d+))?$/.exec(value.trim()) : null;
  const fraction = legacy?.[2]?.slice(0, decimals);
  const amount = withdrawalAmount(legacy ? `${legacy[1]}${fraction ? `.${fraction}` : ''}` : value, decimals);
  if (amount === null) throw new Error('Withdraw amount is invalid or exceeds token precision.');
  return amount;
}

/** Read the untyped `midenNoteId` field the allocator includes on EVM→Miden status entries. */
function extractMidenNoteId(results: unknown[]): string | undefined {
  for (const result of results) {
    if (!result || typeof result !== 'object') continue;
    const value: unknown = Reflect.get(result, 'midenNoteId');
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** Build the direct lending-protocol withdrawal task (retained for reference / non-gasless path). */
export function buildEarnWithdrawTaskDataParams(args: {
  sponsorAddress: Address;
  marketUid: string;
  underlyingAddress: Address;
  amountAtomic: string;
  chainId: number;
  protocolHash: `0x${string}`;
}) {
  return {
    taskType: TaskType.ProtocolInteraction,
    intentData: {
      isNative: false,
      depositTokenAddress: args.underlyingAddress,
      tokenInAmount: args.amountAtomic,
      outputTokenAddress: args.underlyingAddress,
      minTokenOut: '0',
      destinationChainId: String(args.chainId),
      protocolHashIdentifier: args.protocolHash,
      recipient: args.sponsorAddress
    },
    extraDataTypestring: 'string marketUid,string action,string payAsset,bool isAll,bool simulate',
    extraData: {
      marketUid: args.marketUid,
      action: 'withdraw',
      payAsset: args.underlyingAddress,
      isAll: false,
      simulate: true
    }
  };
}

const UNSUPPORTED_MARKET = 'Gasless withdrawal only supports the configured USDC Earn market.';

const isEpochProtocol = (value: unknown): value is '1delta' | 'dummy-lending' =>
  value === '1delta' || value === 'dummy-lending';

const positionLockKey = (owner: string, marketUid: string): string =>
  `position:${owner.toLowerCase()}:${marketUid.toLowerCase()}`;

/** Read under the position lock: a withdrawal waits until every earlier one from its position is terminal. */
async function withdrawalInFlight(owner: string, marketUid: string): Promise<boolean> {
  const rows = await readTransactionIndexChunks(
    Repo.transactions,
    typeIndexSpecs(['earn-withdraw']),
    tx => {
      const inputs: IEarnWithdrawExtraInputs | undefined = tx.extraInputs;
      return (
        NON_TERMINAL_WITHDRAW_PHASES.has(inputs?.phase ?? '') &&
        typeof inputs?.evmOwner === 'string' &&
        inputs.evmOwner.toLowerCase() === owner.toLowerCase() &&
        typeof inputs.marketUid === 'string' &&
        inputs.marketUid.toLowerCase() === marketUid.toLowerCase()
      );
    },
    { limit: 1 }
  );
  return rows.length > 0;
}

/**
 * Submit one withdrawal attempt while recovery can observe its active ownership. A new withdrawal proceeds only
 * when its token is the token of its market uid.
 */
export function gaslessEarnWithdrawalToMiden(
  args: GaslessEarnWithdrawalArgs,
  deps: GaslessEarnWithdrawalDeps = {}
): Promise<GaslessEarnWithdrawalResult> {
  return submitEarnWithdrawal(args, deps, true);
}

/** `verifyMarket` is false for a retry: its row's market and token were checked when the row was created. */
async function submitEarnWithdrawal(
  args: GaslessEarnWithdrawalArgs,
  deps: GaslessEarnWithdrawalDeps,
  verifyMarket: boolean
): Promise<GaslessEarnWithdrawalResult> {
  const sponsorAddress = asAddress(args.evmAddress, 'Position owner');
  const underlyingAddress = getAddress(asAddress(args.underlyingAddress, 'Underlying token'));
  const midenRecipientHex = normalizeMidenIdToHex(args.midenAccountPublicKey);
  if (!args.midenAccountPublicKey) throw new Error('A Miden destination account is required.');
  if (!args.marketUid) throw new Error('The lending market identifier is missing.');
  // Withdraw is a recovery action. The market's own uid gives its chain and token. The position (or the row) gives
  // the token's decimals. The Epoch bridge routes do not limit the market.
  const chainId = Number(args.marketUid.split(':')[1]);
  if (args.chainId !== undefined && args.chainId !== chainId) throw new Error(UNSUPPORTED_MARKET);
  if (verifyMarket && underlyingAddress.toLowerCase() !== args.marketUid.split(':')[2]?.toLowerCase()) {
    throw new Error(UNSUPPORTED_MARKET);
  }
  // The lender key is not a protocol. An unresolved one, or a chain this wallet cannot sign on, refuses
  // before a row exists.
  if (!isEpochProtocol(args.protocol)) throw new Error(UNSUPPORTED_MARKET);
  const protocol = args.protocol;
  const executionChain = epochChain(args.chainId ?? chainId);
  const amountAtomic = parseWithdrawAmount(args.amount, args.underlyingDecimals, !verifyMarket);
  if (amountAtomic <= 0n) throw new Error('Withdraw amount must be greater than zero.');
  // Read before the row exists, so a config that names no allocator refuses without leaving a failed row.
  const apiBaseUrl = args.allocatorUrl ?? getEpochAllocatorUrl();

  const initiateRow = deps.initiateRow ?? initiateEarnWithdrawTransaction;
  const startDeliveryPoll = deps.startDeliveryPoll ?? pollEarnWithdrawDelivery;
  const withSubmissionLock = deps.withSubmissionLock ?? withEarnSubmissionLock;
  const destinationFaucetId = await getNativeAssetId();
  // The review signing is checked against: `args.review`, until the smart-account setup outlasts it and a fresh quote
  // with at least the reviewed floor extends it (`extendWithdrawalReview`).
  let currentReview = args.review;
  const assertReviewedContext = () => {
    if (!currentReview) return;
    assertWithdrawalReviewContext(currentReview);
    // Persisted recovery remains bound to its saved owner, independently of the currently viewed account.
    if (verifyMarket) assertVaultEvmAccountCurrent(args.midenAccountPublicKey, sponsorAddress);
  };
  if (args.review) {
    const review = args.review;
    if (
      review.amount !== args.amount ||
      review.amountAtomic !== amountAtomic.toString() ||
      normalizeMidenIdToHex(review.accountId) !== midenRecipientHex ||
      review.position.owner.toLowerCase() !== sponsorAddress.toLowerCase() ||
      review.position.marketUid.toLowerCase() !== args.marketUid.toLowerCase() ||
      review.position.underlyingAddress.toLowerCase() !== underlyingAddress.toLowerCase() ||
      review.position.decimals !== args.underlyingDecimals ||
      review.allocatorUrl !== apiBaseUrl ||
      normalizeMidenIdToHex(review.destinationFaucetId) !== normalizeMidenIdToHex(destinationFaucetId)
    ) {
      throw new Error('earnWithdrawRefresh');
    }
  }
  const attemptId = v4();
  const attemptStartedAt = Math.floor(Date.now() / 1000);

  const submit = async (context: EarnSubmissionContext): Promise<GaslessEarnWithdrawalResult> => {
    const assertCurrent = () => {
      if (!context.isCurrent()) throw new Error('Withdrawal submission was interrupted.');
    };
    const assertBeforeSigning = () => {
      assertCurrent();
      assertReviewedContext();
    };
    if (await withdrawalInFlight(sponsorAddress, args.marketUid)) throw new Error('earnWithdrawInProgress');
    assertBeforeSigning();
    let balanceCheckedAt = -Infinity;
    if (currentReview) {
      await assertWithdrawalReviewCurrent(currentReview);
      balanceCheckedAt = performance.now();
      assertBeforeSigning();
    }

    let txId: string | undefined;
    const createRow = async (): Promise<string> => {
      const id = await initiateRow(
        args.midenAccountPublicKey,
        amountAtomic,
        sponsorAddress,
        args.marketUid,
        destinationFaucetId,
        args.amount,
        args.underlyingSymbol,
        attemptId,
        attemptStartedAt,
        args.underlyingDecimals,
        protocol,
        executionChain.id
      );
      txId = id;
      assertCurrent();
      await Repo.transactions.where({ id }).modify(row => {
        row.extraInputs = {
          ...row.extraInputs,
          epochAllocatorUrl: apiBaseUrl,
          underlyingAddress,
          protocol,
          chainId: executionChain.id,
          ...(args.review ? { reviewedMinimumReceivedAtomic: args.review.minimumAtomic } : {})
        };
      });
      assertCurrent();
      return id;
    };
    const expected: ExpectedEarnWithdrawIntent = { owner: sponsorAddress, attemptId };
    let preparedExecution: IEarnWithdrawPreparedExecution | undefined;
    let executionPermitted = false;
    const bridgeInfo = (txId: string, nonce: string): IBridgeInInfo => ({
      provider: 'epoch',
      sourceAmount: args.amount,
      sourceSymbol: args.underlyingSymbol,
      intentOwner: sponsorAddress,
      intentNonce: nonce,
      earnWithdrawTxId: txId,
      earnWithdrawAttemptId: attemptId,
      epochAllocatorUrl: apiBaseUrl
    });
    const startRecovery = () => {
      if (!context.isCurrent() || !preparedExecution || !txId) return;
      startDeliveryPoll({
        sponsorAddress,
        nonce: preparedExecution.delivery.nonce,
        txId,
        attemptId,
        immediate: true,
        bridgeInfo: bridgeInfo(txId, preparedExecution.delivery.nonce)
      });
    };
    try {
      if (!verifyMarket || !currentReview) {
        const rowId = await createRow();
        args.onRowCreated?.(rowId);
      }
      assertBeforeSigning();
      const walletClient = buildVaultEvmWalletClient(
        args.midenAccountPublicKey,
        sponsorAddress,
        args.review ? assertBeforeSigning : undefined,
        executionChain
      );
      const sdk = deps.sdk ?? new EpochIntentSDK({ apiBaseUrl, walletClient, allowGaslessSmartAccount: true });
      const ensureSmartAccount = deps.ensureSmartAccount ?? ensureEpochSmartAccount;
      await ensureSmartAccount(args.midenAccountPublicKey, sponsorAddress, sdk, executionChain.id);
      assertCurrent();
      if (currentReview) currentReview = await (deps.extendReview ?? extendWithdrawalReview)(currentReview);
      assertBeforeSigning();
      const status = await sdk.getWalletGaslessStatus(executionChain.id);
      assertBeforeSigning();
      if (!status.is7702Capable) throw new Error('Wallet/chain is not 7702-capable for a gasless withdrawal.');
      if (status.needsSetup) {
        const setup = await sdk.convertToSmartAccount({ chainId: executionChain.id });
        assertBeforeSigning();
        if (!setup.ok) throw new Error('Smart-account conversion failed for the gasless withdrawal.');
      }
      await sdk.helpers.executeActions({
        action: ActionType.Withdraw,
        underlying: underlyingAddress,
        amount: amountAtomic.toString(),
        protocol,
        chainId: executionChain.id,
        marketUid: args.marketUid,
        swapAndBridge: {
          toToken: normalizeMidenIdToHex(destinationFaucetId),
          toChainId: MIDEN_DESTINATION_CHAIN_ID,
          recipient: midenRecipientHex
        },
        gasless: true,
        onBeforeExecute: async execution => {
          assertBeforeSigning();
          if (executionPermitted) throw new Error('Withdrawal execution was already permitted.');
          const identity = {
            owner: sponsorAddress,
            attemptId,
            sourceChainId: executionChain.id,
            destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
            recipientAccountId: args.midenAccountPublicKey,
            destinationFaucetId
          };
          const selected = selectEarnWithdrawPreparedExecution(execution, identity);
          if (!selected) throw new Error('The prepared withdrawal does not match its destination.');
          const review = currentReview;
          if (review) {
            if (performance.now() - balanceCheckedAt >= WITHDRAW_BALANCE_MAX_AGE_MS) {
              await assertWithdrawalReviewCurrent(review);
            }
            assertBeforeSigning();
            const validated = validateEarnWithdrawPreparedExecution(selected, identity);
            if (!validated) throw new Error('earnWithdrawRefresh');
            assertWithdrawalAllocations(
              review,
              validated.allocationRequests.map(request => request.compact.mandate),
              selected.delivery.allocationIndex
            );
          }
          const rowId = txId ?? (await createRow());
          if (verifyMarket && review) args.onRowCreated?.(rowId);
          assertBeforeSigning();
          preparedExecution = selected;
          const prepareExecution = deps.prepareExecution ?? prepareEarnWithdrawExecution;
          if (!(await prepareExecution(rowId, selected, expected, context.isCurrent)))
            throw new Error('The withdrawal preparation could not be saved.');
          assertBeforeSigning();
          const fresh = await Repo.transactions.where({ id: rowId }).first();
          assertBeforeSigning();
          if (
            !fresh ||
            fresh.restoredFromBackup ||
            fresh.status !== ITransactionStatus.Completed ||
            !NON_TERMINAL_WITHDRAW_PHASES.has(fresh.extraInputs?.phase) ||
            !matchesEarnWithdrawIntent(fresh, expected) ||
            fresh.extraInputs.withdrawIntentNonce !== selected.delivery.nonce ||
            (fresh.extraInputs.submissionState !== 'prepared' && fresh.extraInputs.submissionState !== 'accepted') ||
            !matchesPreparedExecution(fresh, selected)
          )
            throw new Error('The saved withdrawal preparation could not be verified.');
          if (
            selected.allocations.some(allocation => BigInt(allocation.expires) <= BigInt(Math.floor(Date.now() / 1000)))
          )
            throw new Error('The prepared withdrawal expired before execution.');
          executionPermitted = true;
        }
      });
      assertCurrent();
      if (!executionPermitted || !preparedExecution || !txId)
        throw new Error('The SDK did not prepare the withdrawal before execution.');
      const markAccepted = deps.markAccepted ?? markEarnWithdrawAccepted;
      await markAccepted(txId, { ...expected, nonce: preparedExecution.delivery.nonce }, context.isCurrent).catch(
        (error: unknown) => console.warn('[earn-withdraw] acceptance patch failed', error)
      );
    } catch (error) {
      if (txId && !executionPermitted && context.isCurrent()) {
        const markNotSent = deps.markNotSent ?? markEarnWithdrawNotSent;
        const message = error instanceof Error ? error.message : String(error);
        await markNotSent(
          txId,
          REFUSAL_SENTENCES.get(message) ?? message,
          expected,
          preparedExecution,
          () => context.isCurrent() && !executionPermitted
        ).catch((failure: unknown) => console.warn('[earn-withdraw] not-sent patch failed', failure));
      }
      if (executionPermitted) startRecovery();
      throw error;
    }
    assertCurrent();
    if (!preparedExecution || !txId) throw new Error('The withdrawal preparation is missing.');
    const nonceString = preparedExecution.delivery.nonce;
    // The poll owns metadata repair independently from status checking.
    startRecovery();
    return { txId, nonce: nonceString, gaslessUsed: true };
  };
  // Held until the durability writes end, so a second submission for the position sees this row; the poll runs outside.
  return withSubmissionLock(positionLockKey(sponsorAddress, args.marketUid), () =>
    withSubmissionLock(attemptId, submit)
  );
}

interface DeliveryPollDeps {
  tryWithSubmissionLock?: typeof tryWithEarnSubmissionLock;
  getSdk?: typeof getEpochReadOnlySdk;
  markAccepted?: typeof markEarnWithdrawAccepted;
  updatePhase?: typeof updateEarnWithdrawPhase;
  resolveNoteId?: typeof resolveBridgeInNoteId;
  registerBridgeIn?: typeof registerPendingBridgeIn;
  startPoll?: typeof startIntentPoll;
}

async function liveWithdrawal(txId: string, expected: ExpectedEarnWithdrawIntent): Promise<ITransaction | undefined> {
  const row = await Repo.transactions.where({ id: txId }).first();
  return row?.type === 'earn-withdraw' &&
    !row.restoredFromBackup &&
    row.status === ITransactionStatus.Completed &&
    hasEarnWithdrawRecoveryWork(row) &&
    matchesEarnWithdrawIntent(row, expected)
    ? row
    : undefined;
}

function matchesPreparedExecution(row: ITransaction, captured: IEarnWithdrawPreparedExecution): boolean {
  const identity = earnWithdrawExecutionIdentity(row);
  const execution = identity && validateEarnWithdrawPreparedExecution(row.extraInputs?.preparedExecution, identity);
  return Boolean(execution && JSON.stringify(execution.preparedExecution) === JSON.stringify(captured));
}

const allocationLockKey = (attemptId: string, nonce: string): string => `allocation:${attemptId}:${nonce}`;

// A leg the chain has not recorded yet carries a null transaction hash.
function positiveStatus(value: unknown): value is IntentTransactionStatus[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(entry => {
      if (entry === null || typeof entry !== 'object') return false;
      const transactionHash: unknown = Reflect.get(entry, 'transactionHash');
      return (
        Number.isSafeInteger(Reflect.get(entry, 'chainId')) &&
        typeof Reflect.get(entry, 'status') === 'string' &&
        Reflect.get(entry, 'status').length > 0 &&
        (transactionHash === null || typeof transactionHash === 'string')
      );
    })
  );
}

/** Track delivery while independently repairing each exact prepared allocation. */
export function pollEarnWithdrawDelivery(args: {
  sponsorAddress: `0x${string}`;
  nonce: string;
  txId: string;
  attemptId?: string;
  bridgeInfo?: IBridgeInInfo;
  immediate?: boolean;
  intervalMs?: number;
  maxAttempts?: number;
  deps?: DeliveryPollDeps;
}): void {
  const { sponsorAddress, nonce, txId, intervalMs = 3000, maxAttempts = 100, immediate, deps = {} } = args;
  if (!isEvmAddress(sponsorAddress) || !nonce) return;
  const getSdk = deps.getSdk ?? getEpochReadOnlySdk;
  const updatePhase = deps.updatePhase ?? updateEarnWithdrawPhase;
  const resolveNoteId = deps.resolveNoteId ?? resolveBridgeInNoteId;
  const registerBridgeIn = deps.registerBridgeIn ?? registerPendingBridgeIn;
  const markAccepted = deps.markAccepted ?? markEarnWithdrawAccepted;
  const startPoll = deps.startPoll ?? startIntentPoll;
  const expected: ExpectedEarnWithdrawIntent = {
    owner: sponsorAddress,
    nonce,
    attemptId: effectiveWithdrawAttemptId(txId, args.attemptId)
  };
  let registered = args.bridgeInfo === undefined;
  let registrationInFlight = false;
  let registrationDue = 0;
  let registrationBackoff = 30_000;
  let acceptedWriteInFlight = false;
  let deliveryTerminal = false;
  let capturedExecution: IEarnWithdrawPreparedExecution | undefined;
  let states: { accepted: boolean; inFlight: boolean; failures: number; repairDue: number }[] | undefined;
  startPoll({
    key: earnWithdrawPollKey(sponsorAddress, nonce),
    intervalMs,
    maxAttempts,
    immediate,
    tick: async context => {
      const row = await liveWithdrawal(txId, expected);
      if (!context.isCurrent()) return;
      if (!row) {
        context.markTerminal();
        return;
      }
      const identity = earnWithdrawExecutionIdentity(row);
      const execution = identity && validateEarnWithdrawPreparedExecution(row.extraInputs.preparedExecution, identity);
      if (!execution && row.extraInputs.preparedExecution !== undefined) {
        context.markTerminal();
        return;
      }
      if (!registered && !registrationInFlight && args.bridgeInfo && Date.now() >= registrationDue) {
        registrationInFlight = true;
        void registerBridgeIn(sponsorAddress, nonce, args.bridgeInfo)
          .then(() => {
            if (context.isCurrent()) registered = true;
          })
          .catch((error: unknown) => console.warn('[earn-withdraw] bridge-in registration failed', error))
          .finally(() => {
            registrationInFlight = false;
            registrationDue = Date.now() + registrationBackoff;
            registrationBackoff = Math.min(registrationBackoff * 2, 300_000);
          });
      }
      const applyDelivery = async (results: IntentTransactionStatus[]) => {
        if (!context.isCurrent()) return;
        const fresh = await liveWithdrawal(txId, expected);
        if (!context.isCurrent()) return;
        const { outcome, failedLeg, source } = resolveEarnIntentOutcome(results, MIDEN_DESTINATION_CHAIN_ID);
        if (outcome !== 'pending') deliveryTerminal = true;
        try {
          if (fresh && NON_TERMINAL_WITHDRAW_PHASES.has(fresh.extraInputs.phase)) {
            if (outcome === 'done') {
              const evmTxHash = source?.transactionHash || undefined;
              await updatePhase(txId, 'delivering', evmTxHash ? { evmTxHash } : undefined, undefined, expected);
            } else if (outcome === 'failed') {
              const step =
                failedLeg === 'destination'
                  ? 'delivery_poll_destination_failed'
                  : failedLeg === 'source'
                    ? 'delivery_poll_source_failed'
                    : undefined;
              await updatePhase(
                txId,
                'failed',
                {
                  error: 'The withdrawal intent failed on Epoch.',
                  ...(step !== undefined ? { failure: { step } } : {})
                },
                undefined,
                expected
              );
            }
          }
        } finally {
          const noteId = extractMidenNoteId(results);
          if (context.isCurrent() && noteId)
            await resolveNoteId(sponsorAddress, nonce, noteId).catch((error: unknown) =>
              console.warn('[earn-withdraw] note resolution failed', error)
            );
        }
      };
      if (!execution) {
        const sdk = await getSdk(sponsorAddress, row.extraInputs.epochAllocatorUrl);
        if (!context.isCurrent() || !(await liveWithdrawal(txId, expected)) || !context.isCurrent()) return;
        const results = await readEpochIntentStatus(sdk, sponsorAddress, nonce);
        if (!context.isCurrent()) return;
        try {
          await applyDelivery(results);
        } finally {
          if (deliveryTerminal && registered) context.markTerminal();
        }
        return;
      }
      if (capturedExecution && !matchesPreparedExecution(row, capturedExecution)) {
        context.markTerminal();
        return;
      }
      capturedExecution = execution.preparedExecution;
      const selectedIndex = execution.preparedExecution.delivery.allocationIndex;
      if (execution.preparedExecution.delivery.nonce !== nonce) {
        context.markTerminal();
        return;
      }
      if (!states)
        states = execution.allocationRequests.map(() => ({
          accepted: row.extraInputs.submissionState === 'accepted',
          inFlight: false,
          failures: 0,
          repairDue: 0
        }));
      const allocationStates = states;
      const selectedState = allocationStates[selectedIndex];
      if (selectedState && row.extraInputs.phase === 'received' && row.extraInputs.midenNoteId)
        selectedState.accepted = true;
      const finishAcceptance = async () => {
        if (!context.isCurrent() || acceptedWriteInFlight || !allocationStates.every(state => state.accepted)) return;
        acceptedWriteInFlight = true;
        try {
          const fresh = await liveWithdrawal(txId, expected);
          if (!context.isCurrent() || !fresh || !matchesPreparedExecution(fresh, execution.preparedExecution)) return;
          if (
            fresh.extraInputs.submissionState !== 'accepted' &&
            !(await markAccepted(txId, expected, context.isCurrent))
          )
            return;
          if (!context.isCurrent()) return;
          if (
            (deliveryTerminal || fresh.extraInputs.phase === 'received' || fresh.extraInputs.phase === 'failed') &&
            registered
          )
            context.markTerminal();
        } finally {
          acceptedWriteInFlight = false;
        }
      };
      for (const [index, request] of execution.allocationRequests.entries()) {
        const state = allocationStates[index];
        if (!state || state.inFlight) continue;
        const selected = index === selectedIndex;
        if (!selected && (state.accepted || Date.now() < state.repairDue)) continue;
        if (selected && row.extraInputs.phase === 'received') continue;
        state.inFlight = true;
        void (async () => {
          const repairAttempted = !state.accepted && Date.now() >= state.repairDue;
          try {
            const sdk = await getSdk(sponsorAddress, row.extraInputs.epochAllocatorUrl);
            if (!context.isCurrent() || !(await liveWithdrawal(txId, expected)) || !context.isCurrent()) return;
            let results: unknown;
            try {
              results = await readEpochIntentStatus(sdk, request.compact.sponsor, request.compact.nonce);
            } catch (error) {
              console.warn('[earn-withdraw] allocation status failed', error);
            }
            if (!context.isCurrent()) return;
            if (positiveStatus(results)) {
              state.accepted = true;
              if (selected) await applyDelivery(results);
            }
            if (!context.isCurrent() || state.accepted || Date.now() < state.repairDue) return;
            const fresh = await liveWithdrawal(txId, expected);
            if (
              !context.isCurrent() ||
              !fresh ||
              !matchesPreparedExecution(fresh, execution.preparedExecution) ||
              (selected && fresh.extraInputs.phase === 'failed')
            )
              return;
            const tryWithAllocationLock = deps.tryWithSubmissionLock ?? tryWithEarnSubmissionLock;
            const result = await tryWithAllocationLock(
              allocationLockKey(expected.attemptId, request.compact.nonce),
              async lock => {
                const current = await liveWithdrawal(txId, expected);
                if (
                  !lock.isCurrent() ||
                  !context.isCurrent() ||
                  !current ||
                  !matchesPreparedExecution(current, execution.preparedExecution)
                )
                  return false;
                await sdk.retryIntentSolve(request);
                return lock.isCurrent() && context.isCurrent();
              }
            );
            if (context.isCurrent() && result.acquired && result.value) state.accepted = true;
          } catch (error) {
            console.warn('[earn-withdraw] allocation repair failed', error);
          } finally {
            state.inFlight = false;
            if (!state.accepted && repairAttempted) {
              state.repairDue = Date.now() + Math.min(30_000 * 2 ** state.failures, 300_000);
              state.failures += 1;
            }
            await finishAcceptance().catch((error: unknown) =>
              console.warn('[earn-withdraw] acceptance patch failed', error)
            );
          }
        })();
      }
      await finishAcceptance();
    }
  });
}

interface ResumeDeps extends DeliveryPollDeps {
  startDeliveryPoll?: typeof pollEarnWithdrawDelivery;
  findBridgeIn?: typeof findPendingBridgeInByEarnWithdrawTxId;
  tryWithSubmissionLock?: typeof tryWithEarnSubmissionLock;
}

/** Recover an interrupted attempt only after its submitting document releases ownership. */
export async function resumeEarnWithdrawal(txId: string, deps: ResumeDeps = {}): Promise<void> {
  const row = await Repo.transactions.where({ id: txId }).first();
  if (!row || !hasEarnWithdrawRecoveryWork(row)) return;
  const expected: ExpectedEarnWithdrawIntent = {
    owner: row.extraInputs.evmOwner,
    nonce: row.extraInputs.withdrawIntentNonce,
    attemptId: effectiveWithdrawAttemptId(txId, row.extraInputs.submissionAttemptId)
  };
  const updatePhase = deps.updatePhase ?? updateEarnWithdrawPhase;
  if (
    row.restoredFromBackup ||
    (!row.extraInputs.withdrawIntentNonce && !row.extraInputs.preparedExecution && isEarnWithdrawalStale(row))
  ) {
    await updatePhase(
      txId,
      'failed',
      {
        error: row.restoredFromBackup ? RESTORED_WITHDRAW_UNVERIFIABLE : 'Withdrawal timed out.',
        ...(row.restoredFromBackup ? {} : { failure: { step: 'resume_stale_timeout' } })
      },
      undefined,
      row.restoredFromBackup ? undefined : expected
    );
    return;
  }
  const tryWithSubmissionLock = deps.tryWithSubmissionLock ?? tryWithEarnSubmissionLock;
  await tryWithSubmissionLock(expected.attemptId, async context => {
    const fresh = await Repo.transactions.where({ id: txId }).first();
    if (!context.isCurrent() || fresh?.type !== 'earn-withdraw' || fresh.restoredFromBackup) return;
    if (!hasEarnWithdrawRecoveryWork(fresh) || !matchesEarnWithdrawIntent(fresh, expected)) return;
    const ei = fresh.extraInputs;
    if (!isEvmAddress(ei.evmOwner)) {
      await updatePhase(
        txId,
        'failed',
        { error: 'Withdrawal was interrupted before it was submitted.', failure: { step: 'resume_invalid_owner' } },
        undefined,
        expected
      );
      return;
    }
    let nonce = ei.withdrawIntentNonce;
    if (!nonce) {
      const findBridgeIn = deps.findBridgeIn ?? findPendingBridgeInByEarnWithdrawTxId;
      const pending = await findBridgeIn(txId, expected.attemptId);
      if (!context.isCurrent()) return;
      if (pending && pending.userAddress.toLowerCase() === ei.evmOwner.toLowerCase()) {
        nonce = pending.intentNonce;
        await updatePhase(txId, 'redeeming', { withdrawIntentNonce: nonce }, undefined, { ...expected, nonce }).catch(
          (error: unknown) => console.warn('[earn-withdraw] resume nonce re-persist failed', error)
        );
        if (!context.isCurrent()) return;
      }
    }
    if (!nonce) {
      await updatePhase(
        txId,
        'failed',
        { error: 'Withdrawal was interrupted before it was submitted.', failure: { step: 'resume_missing_nonce' } },
        undefined,
        expected
      );
      return;
    }
    const startDeliveryPoll = deps.startDeliveryPoll ?? pollEarnWithdrawDelivery;
    startDeliveryPoll({
      sponsorAddress: ei.evmOwner,
      nonce,
      txId,
      attemptId: expected.attemptId,
      immediate: true,
      bridgeInfo: {
        provider: 'epoch',
        sourceAmount: ei.sourceAmount,
        sourceSymbol: ei.sourceSymbol,
        intentOwner: ei.evmOwner,
        intentNonce: nonce,
        earnWithdrawTxId: txId,
        earnWithdrawAttemptId: expected.attemptId,
        epochAllocatorUrl: ei.epochAllocatorUrl
      },
      deps
    });
  });
}

/** Repair stale/restored rows locally before attempting any polling ownership. */
export async function reconcileEarnWithdrawals(deps: ResumeDeps = {}): Promise<void> {
  const rows = await readTransactionIndexChunks(
    Repo.transactions,
    typeIndexSpecs(['earn-withdraw']),
    hasEarnWithdrawRecoveryWork
  );
  for (const row of rows) {
    if (!hasEarnWithdrawRecoveryWork(row)) continue;
    await resumeEarnWithdrawal(row.id, deps).catch((error: unknown) =>
      console.warn('[earn-withdraw] reconcile resume failed', error)
    );
  }
}

type ResubmitDeps = Omit<GaslessEarnWithdrawalDeps, 'initiateRow'>;

const MISSING_RETRY_DETAILS = 'This withdrawal is missing the market details needed to retry - start a new withdrawal.';

/**
 * A retry recovers funds, so it uses the decimals that the row recorded for its token. It does not read them again.
 * A row from before the wallet recorded them refuses.
 */
function retryDecimals(sourceDecimals: number | undefined): number {
  if (sourceDecimals === undefined) throw new Error(MISSING_RETRY_DETAILS);
  return sourceDecimals;
}

/** Retry with a new intent and attempt identity while keeping the existing history row. */
export async function resubmitEarnWithdrawal(txId: string, deps: ResubmitDeps = {}): Promise<void> {
  try {
    await resubmitSource(txId, deps);
  } catch (error) {
    const sentence = error instanceof Error ? REFUSAL_SENTENCES.get(error.message) : undefined;
    throw sentence === undefined ? error : new Error(sentence, { cause: error });
  }
}

async function resubmitSource(txId: string, deps: ResubmitDeps): Promise<void> {
  const row = await Repo.transactions.where({ id: txId }).first();
  if (row?.type !== 'earn-withdraw') throw new Error(`Transaction ${txId} is not an earn-withdraw`);
  if (row.restoredFromBackup) throw new Error(RESTORED_WITHDRAW_UNVERIFIABLE);
  const ei = row.extraInputs;
  if (earnWithdrawalRetryKind(row) !== 'source') return;
  if (!isEvmAddress(ei.evmOwner)) {
    throw new Error('This withdrawal has no valid position owner recorded - start a new withdrawal.');
  }
  if (!ei.marketUid || !ei.sourceAmount) throw new Error(MISSING_RETRY_DETAILS);
  // A legacy row has no stored protocol. Refuse it before a quote, account setup, or another execution.
  // The chain may be derived from the saved market uid only once that protocol is present.
  if (!isEpochProtocol(ei.protocol)) throw new Error(UNSUPPORTED_MARKET);
  const protocol = ei.protocol;
  const previous: ExpectedEarnWithdrawIntent = {
    owner: ei.evmOwner,
    nonce: ei.withdrawIntentNonce,
    attemptId: effectiveWithdrawAttemptId(txId, ei.submissionAttemptId)
  };
  const [, marketChain, marketUnderlying] = ei.marketUid.split(':');
  const marketChainId = Number(marketChain);
  const chainId = ei.chainId ?? marketChainId;
  const underlyingAddress = ei.underlyingAddress ?? marketUnderlying;
  if (!underlyingAddress) throw new Error(MISSING_RETRY_DETAILS);
  const underlyingDecimals = retryDecimals(ei.sourceDecimals);
  let review: EarnWithdrawalQuote | undefined;
  if (ei.reviewedMinimumReceivedAtomic !== undefined) {
    // Source retries get fresh availability and a fresh quote for the saved selected amount.
    // Retain the original floor; a worse route requires the user to start another review.
    if (!/^\d+$/.test(ei.reviewedMinimumReceivedAtomic)) throw new Error('earnWithdrawRefresh');
    const fresh = await fetchEarnPositions({
      accountId: row.accountId,
      owners: [ei.evmOwner],
      markets: [ei.marketUid]
    });
    if (fresh.errors.length) throw new Error('earnPositionsUnavailable');
    const position = fresh.positions.find(
      p =>
        p.owner.toLowerCase() === ei.evmOwner.toLowerCase() && p.marketUid.toLowerCase() === ei.marketUid.toLowerCase()
    );
    if (!position) throw new Error('earnWithdrawRefresh');
    review = await quoteEarnWithdrawal({ position, amount: ei.sourceAmount, accountId: row.accountId });
    if (BigInt(review.minimumAtomic) < BigInt(ei.reviewedMinimumReceivedAtomic)) throw new Error('earnWithdrawRefresh');
  }
  await submitEarnWithdrawal(
    {
      midenAccountPublicKey: row.accountId,
      evmAddress: ei.evmOwner,
      marketUid: ei.marketUid,
      underlyingAddress,
      underlyingSymbol: ei.sourceSymbol,
      allocatorUrl: ei.epochAllocatorUrl,
      amount: ei.sourceAmount,
      underlyingDecimals,
      protocol,
      chainId,
      ...(review ? { review } : {})
    },
    {
      ...deps,
      initiateRow: async (
        _account,
        _amount,
        _owner,
        _market,
        _faucet,
        _sourceAmount,
        _symbol,
        attemptId,
        startedAt
      ) => {
        if (!attemptId || startedAt === undefined) throw new Error('Withdrawal attempt identity is missing.');
        let claimed = false;
        await Repo.transactions.where({ id: txId }).modify(current => {
          if (
            current.type !== 'earn-withdraw' ||
            current.restoredFromBackup ||
            earnWithdrawalRetryKind(current) !== 'source' ||
            !matchesEarnWithdrawIntent(current, previous)
          ) {
            return;
          }
          current.extraInputs = {
            ...current.extraInputs,
            phase: 'redeeming',
            submissionState: 'preparing',
            preparedExecution: undefined,
            submissionAttemptId: attemptId,
            attemptStartedAt: startedAt,
            withdrawIntentNonce: undefined,
            evmTxHash: undefined,
            midenNoteId: undefined,
            outputAmount: undefined,
            outputSymbol: undefined,
            error: undefined
          };
          current.error = undefined;
          claimed = true;
        });
        if (!claimed) throw new Error('This withdrawal attempt is no longer available to retry.');
        return txId;
      }
    },
    false
  );
}

type EarnWithdrawalRetryDeps = ResubmitDeps & ResumeDeps;

/** Retry only the operation permitted by the durable submission evidence. */
export async function retryEarnWithdrawal(txId: string, deps: EarnWithdrawalRetryDeps = {}): Promise<void> {
  const row = await Repo.transactions.where({ id: txId }).first();
  const kind = earnWithdrawalRetryKind(row);
  if (kind === 'source') {
    await resubmitEarnWithdrawal(txId, deps);
    return;
  }
  if (kind !== 'allocation' || !row) return;
  const expected: ExpectedEarnWithdrawIntent = {
    owner: row.extraInputs.evmOwner,
    nonce: row.extraInputs.withdrawIntentNonce,
    attemptId: effectiveWithdrawAttemptId(txId, row.extraInputs.submissionAttemptId)
  };
  const withSubmissionLock = deps.withSubmissionLock ?? withEarnSubmissionLock;
  await withSubmissionLock(expected.attemptId, async context => {
    let claimed: ITransaction | undefined;
    await Repo.transactions.where({ id: txId }).modify(current => {
      if (
        !context.isCurrent() ||
        earnWithdrawalRetryKind(current) !== 'allocation' ||
        !matchesEarnWithdrawIntent(current, expected)
      )
        return;
      current.extraInputs = { ...current.extraInputs, phase: 'redeeming', error: undefined };
      current.error = undefined;
      claimed = current;
    });
    if (!context.isCurrent() || !claimed) return;
    const identity = earnWithdrawExecutionIdentity(claimed);
    const execution =
      identity && validateEarnWithdrawPreparedExecution(claimed.extraInputs.preparedExecution, identity);
    if (!execution || !isEvmAddress(expected.owner) || !expected.nonce) return;
    const request = execution.allocationRequests[execution.preparedExecution.delivery.allocationIndex];
    if (!request) return;
    let callingRetrySolve = false;
    try {
      const sdk = await (deps.getSdk ?? getEpochReadOnlySdk)(expected.owner, row.extraInputs.epochAllocatorUrl);
      if (!context.isCurrent()) return;
      const fresh = await liveWithdrawal(txId, expected);
      if (!context.isCurrent() || !fresh || !matchesPreparedExecution(fresh, execution.preparedExecution)) return;
      await withSubmissionLock(allocationLockKey(expected.attemptId, request.compact.nonce), async lock => {
        const current = await liveWithdrawal(txId, expected);
        if (
          !context.isCurrent() ||
          !lock.isCurrent() ||
          !current ||
          !matchesPreparedExecution(current, execution.preparedExecution)
        )
          return;
        callingRetrySolve = true;
        await sdk.retryIntentSolve(request);
        callingRetrySolve = false;
      });
    } catch (error) {
      if (context.isCurrent())
        await (deps.updatePhase ?? updateEarnWithdrawPhase)(
          txId,
          'failed',
          {
            error: error instanceof Error ? error.message : String(error),
            failure: callingRetrySolve ? { step: 'retry_allocation_solve', cause: error } : { cause: error }
          },
          undefined,
          expected
        ).catch((failure: unknown) => console.warn('[earn-withdraw] retry-phase patch failed', failure));
      throw error;
    } finally {
      if (context.isCurrent())
        (deps.startDeliveryPoll ?? pollEarnWithdrawDelivery)({
          sponsorAddress: expected.owner,
          nonce: expected.nonce,
          txId,
          attemptId: expected.attemptId,
          immediate: true,
          bridgeInfo: {
            provider: 'epoch',
            sourceAmount: claimed.extraInputs.sourceAmount,
            sourceSymbol: claimed.extraInputs.sourceSymbol,
            intentOwner: expected.owner,
            intentNonce: expected.nonce,
            earnWithdrawTxId: txId,
            earnWithdrawAttemptId: expected.attemptId,
            epochAllocatorUrl: claimed.extraInputs.epochAllocatorUrl
          },
          deps
        });
    }
  });
}
