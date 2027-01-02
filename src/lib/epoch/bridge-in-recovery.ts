import {
  COMPACT_ABI,
  type CompactRequest,
  type EpochIntentSDK,
  type EpochIntentSDKConfig,
  type GetForcedWithdrawalStatusResult
} from '@epoch-protocol/epoch-intents-sdk';
import { buildCreateAllocationRequest } from '@epoch-protocol/epoch-intents-sdk/dist/sdk/quote.js';
import { getCompactData } from '@epoch-protocol/epoch-intents-sdk/dist/services/compact-data.js';
import { resolveCompactAddress } from '@epoch-protocol/epoch-intents-sdk/dist/services/shared.js';
import { type Address, type Hex, isAddress, isHex } from 'viem';

import { bridgeOperationOf, hasBridgeOperation } from 'lib/bridge/operation';
import {
  RelayApiError,
  type RelayErrorCode,
  RelayExpiredError,
  RelayMismatchError,
  RelayNotSubmittedError,
  type RelayRefusalReason,
  RelayRefusedError,
  RelayRevertedError,
  RelayStillPendingError,
  RelayUnavailableError,
  RelayUnknownOutcomeError
} from 'lib/evm-relay/errors';
import type { RelaySendHooks } from 'lib/evm-relay/provider';
import { isRelayAccountAddress } from 'lib/evm-relay/source';
import { registerPendingBridgeIn } from 'lib/miden/activity/bridge-in';
import type { IBridgedReceiveExtraInputs, IEpochLockedDeposit, ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { getEpochAllocatorUrl } from 'lib/remote-config/values';
import { waitForEvmReceipt } from 'lib/walletconnect/receipt';

import { epochLockedDepositState, nowSec, readCompactLockBalance } from './bridge-in-lock';
import { compactLockToken } from './bridge-in-lock-scan';
import {
  buildEpochWalletClient,
  epochChain,
  getEvmConnection,
  getEvmSourceConnection,
  switchWebWalletChain
} from './client';
import {
  clearForcedWithdrawalRecord,
  type CompactLockRef,
  readForcedWithdrawalRecord,
  writeForcedWithdrawalRecord
} from './forced-withdrawal-record';
import { getEpochSdk } from './sdk';

export type { CompactLockRef } from './forced-withdrawal-record';

/** Why a recovery action refused to run. The screen shows a sentence for each reason. */
export type LockedDepositErrorReason =
  | 'notRecoverable'
  | 'walletDisconnected'
  | 'wrongAccount'
  | 'wrongChain'
  | 'withdrawalNotStarted'
  | 'withdrawalNotDue'
  | 'depositMissing'
  | 'balanceUnreadable'
  | 'lockMismatch'
  /** The relay does not pay for this recovery: an older service, or a lock that it does not accept. */
  | 'relayNotSponsored'
  /** The relay took its limit of free recoveries for now, or the address asked too often. */
  | 'relayLimited'
  /** The relay does not answer, cannot pay the gas now, or its answer cannot be trusted. Nothing was sent. */
  | 'relayUnavailable'
  /** The relay has the transaction, or can have it, and its end is not known yet. It can still land. */
  | 'relayPending'
  /** The relay transaction reverted, expired or fails in simulation. The deposit is still in the lock. */
  | 'relayFailed';

export class LockedDepositError extends Error {
  readonly reason: LockedDepositErrorReason;

  constructor(reason: LockedDepositErrorReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LockedDepositError';
    this.reason = reason;
  }
}

interface LockedDepositRow {
  inputs: IBridgedReceiveExtraInputs;
  lock: IEpochLockedDeposit;
  sponsor: Address;
}

/** Read row `txId` and refuse when it does not hold a locked deposit that this wallet can recover. */
async function readLockedDeposit(txId: string): Promise<LockedDepositRow> {
  const row = await Repo.transactions.get(txId);
  const inputs: IBridgedReceiveExtraInputs | undefined = row?.type === 'bridged-receive' ? row.extraInputs : undefined;
  const lock = inputs?.epochLockedDeposit;
  if (
    row === undefined ||
    hasBridgeOperation(row) ||
    row.recovered === true ||
    inputs === undefined ||
    lock === undefined ||
    epochLockedDepositState(lock, inputs.phase, row.restoredFromBackup === true) !== 'locked' ||
    !isAddress(lock.sponsorAddress)
  ) {
    throw new LockedDepositError('notRecoverable', 'This deposit cannot be recovered from this wallet.');
  }
  return { inputs, lock, sponsor: lock.sponsorAddress };
}

/** True when `sponsor` is the relay address of an account of this wallet, whether or not the relay is on. */
export function isRelaySponsor(sponsor: string): boolean {
  return isRelayAccountAddress(sponsor);
}

/**
 * Why the connected EVM wallet cannot sign for `sponsor`, or undefined when it is the sponsor. A sponsor that is the
 * relay address of an account of this wallet needs no connected wallet: the relay sends for it.
 */
export function sponsorWalletRefusal(
  connectedAddress: string | undefined,
  sponsor: string
): Extract<LockedDepositErrorReason, 'walletDisconnected' | 'wrongAccount'> | undefined {
  if (isRelaySponsor(sponsor)) return undefined;
  if (!connectedAddress) return 'walletDisconnected';
  if (connectedAddress.toLowerCase() !== sponsor.toLowerCase()) return 'wrongAccount';
  return undefined;
}

/** Refuse when the connected EVM wallet is not `sponsor`. */
function assertSponsorWallet(connectedAddress: string | undefined, sponsor: string): void {
  switch (sponsorWalletRefusal(connectedAddress, sponsor)) {
    case 'walletDisconnected':
      throw new LockedDepositError('walletDisconnected', 'Connect the EVM wallet that made this deposit.');
    case 'wrongAccount':
      throw new LockedDepositError('wrongAccount', 'The connected EVM wallet did not make this deposit.');
    case undefined:
    default:
      return;
  }
}

type RelayFailureReason = Extract<
  LockedDepositErrorReason,
  'relayNotSponsored' | 'relayLimited' | 'relayUnavailable' | 'relayPending' | 'relayFailed'
>;

function relayRefusalFailure(reason: RelayRefusalReason): RelayFailureReason {
  switch (reason) {
    case 'recovery-not-sponsored':
    case 'target-not-allowed':
      return 'relayNotSponsored';
    default:
      return 'relayUnavailable';
  }
}

function relayApiFailure(code: RelayErrorCode): RelayFailureReason {
  switch (code) {
    case 'recovery_not_sponsored':
    case 'fee_too_low':
    case 'target_not_allowed':
    case 'unsupported_chain':
    case 'invalid_request':
      return 'relayNotSponsored';
    case 'rate_limited':
      return 'relayLimited';
    case 'busy':
      return 'relayPending';
    case 'simulation_failed':
    case 'stale_request':
      return 'relayFailed';
    default:
      return 'relayUnavailable';
  }
}

/** The recovery reason of a relay error, or undefined for an error that is not from the relay (a locked vault). */
function relayFailureReason(error: unknown): RelayFailureReason | undefined {
  switch (true) {
    case error instanceof RelayRefusedError:
      return relayRefusalFailure(error.reason);
    case error instanceof RelayApiError:
      return relayApiFailure(error.code);
    case error instanceof RelayStillPendingError:
    case error instanceof RelayUnknownOutcomeError:
      return 'relayPending';
    case error instanceof RelayRevertedError:
    case error instanceof RelayExpiredError:
    case error instanceof RelayNotSubmittedError:
      return 'relayFailed';
    case error instanceof RelayUnavailableError:
    case error instanceof RelayMismatchError:
      return 'relayUnavailable';
    default:
      return undefined;
  }
}

function relayFailureText(reason: RelayFailureReason): string {
  switch (reason) {
    case 'relayNotSponsored':
      return 'The relay does not pay for this recovery.';
    case 'relayLimited':
      return 'The relay reached its limit of free recoveries. Try again later.';
    case 'relayUnavailable':
      return 'The relay is not available now. Try again later.';
    case 'relayPending':
      return 'A relay transaction of this address is not final yet.';
    case 'relayFailed':
      return 'The relay transaction did not succeed. The deposit is still in the lock.';
  }
}

/**
 * The sends of ONE recovery action. The Epoch SDK gives a send error back as a new error with the text alone, so the
 * typed relay error is caught at the relay provider (`onSendError`) and `run` puts it back.
 */
interface RecoverySends {
  /** For the `onSendError` hook of the relay provider. An external wallet has none, so it never reports here. */
  onSendError: (error: unknown) => void;
  /**
   * Runs one step that sends one transaction. A relay failure of this step throws a `LockedDepositError` with the
   * relay error as its cause. Every other error goes to the caller as it is. A relay error of an earlier step never
   * counts: each step starts with none, and the steps of an action run one after the other.
   */
  run<T>(step: () => Promise<T>): Promise<T>;
}

function recoverySends(): RecoverySends {
  let sendError: unknown;
  return {
    onSendError: error => {
      sendError = error;
    },
    async run(step) {
      sendError = undefined;
      try {
        return await step();
      } catch (error) {
        const relayError = sendError ?? error;
        const reason = relayFailureReason(relayError);
        if (reason === undefined) throw error;
        throw new LockedDepositError(reason, relayFailureText(reason), { cause: relayError });
      }
    }
  };
}

/** The relay hooks of a recovery send: the claim that names the lock, so the relay pays, and the error report. */
function recoveryHooks(lock: Pick<CompactLockRef, 'lockId'>, sends: RecoverySends): RelaySendHooks {
  return { recovery: { lockId: BigInt(lock.lockId) }, onSendError: sends.onSendError };
}

/**
 * The SDK on the connected EVM wallet. Refuse when no wallet is connected or when it is not the sponsor: only the
 * sponsor can register or withdraw the deposit. Move a web wallet to the deposit chain first. The wallet can change
 * its account while it switches chain, so check the sponsor again after the switch, and bind the SDK to the sponsor.
 *
 * A sponsor that is the relay address of an account of this wallet needs no external wallet and no chain switch: the
 * SDK sends through the relay provider on the deposit chain, each send with the recovery claim of the lock. That SDK is
 * built for this call and is not cached, so a claim never goes with a send of another lock. When the relay does not
 * serve the deposit chain now, refuse as `relayUnavailable`: no external wallet can sign for a relay address.
 */
async function connectSponsorSdk(
  lock: CompactLockRef,
  allocatorUrl: string,
  sends: RecoverySends
): Promise<{ sdk: EpochIntentSDK; isRelay: boolean }> {
  const sponsor = sponsorOf(lock);
  let connection = await getEvmSourceConnection(sponsor, lock.chainId);
  if (!connection.isRelay && isRelaySponsor(sponsor)) {
    throw new LockedDepositError('relayUnavailable', relayFailureText('relayUnavailable'));
  }
  assertSponsorWallet(connection.address, sponsor);
  if (!connection.isRelay && !connection.isNative && connection.chainId !== lock.chainId) {
    await switchWebWalletChain(lock.chainId);
    connection = await getEvmSourceConnection(sponsor, lock.chainId);
    assertSponsorWallet(connection.address, sponsor);
    if (connection.chainId !== lock.chainId) {
      throw new LockedDepositError('wrongChain', 'Switch the EVM wallet to the network of this deposit.');
    }
  }
  const sdk = await sends.run(() =>
    getEpochSdk({
      chainId: lock.chainId,
      allocatorUrl,
      account: sponsor,
      ...(connection.isRelay ? { relayHooks: recoveryHooks(lock, sends) } : {})
    })
  );
  if (sdk) return { sdk, isRelay: connection.isRelay === true };
  if (connection.isRelay) {
    throw new LockedDepositError('relayUnavailable', relayFailureText('relayUnavailable'));
  }
  // The SDK getter found no wallet, or another account, at the moment it built the SDK.
  const { address } = await getEvmConnection();
  if (address) throw new LockedDepositError('wrongAccount', 'The connected EVM wallet did not make this deposit.');
  throw new LockedDepositError('walletDisconnected', 'Connect the EVM wallet that made this deposit.');
}

/** Unix seconds from which the sponsor can withdraw, when The Compact reports a withdrawal in progress. */
export function withdrawableAtOf(result: GetForcedWithdrawalStatusResult): number | undefined {
  switch (result.status) {
    case 'Pending':
    case 'Enabled':
      return Number(result.enabledAt);
    case 'Disabled':
    default:
      return undefined;
  }
}

type LockedDepositPatch = Partial<
  Pick<
    IEpochLockedDeposit,
    'withdrawEnabledAt' | 'withdrawableAt' | 'withdrawTxHash' | 'withdrawnAmount' | 'withdrawnAt' | 'emptiedAt'
  >
>;

/** Whether `lock` is in the lock of `ref`: the same chain, lock id and sponsor. */
const isOnLock = (lock: IEpochLockedDeposit, ref: CompactLockRef): boolean =>
  lock.chainId === ref.chainId &&
  lock.lockId === ref.lockId &&
  lock.sponsorAddress.toLowerCase() === ref.sponsorAddress.toLowerCase();

function protectedSourceOnLock(row: ITransaction, ref: CompactLockRef): boolean {
  const inputs: IBridgedReceiveExtraInputs | undefined = row.type === 'bridged-receive' ? row.extraInputs : undefined;
  if (!inputs) return false;
  const tagged = hasBridgeOperation(row);
  const operation = tagged ? bridgeOperationOf(row) : undefined;
  const route = operation?.review.route;
  const originalReceive = route?.provider === 'epoch' && route.mode === 'receive';
  if (!tagged && !row.restoredFromBackup && !row.recovered) return false;
  const lock = inputs.epochLockedDeposit;
  if (lock && typeof lock.sponsorAddress === 'string' && isOnLock(lock, ref)) return true;
  if (inputs.provider !== 'epoch' && !originalReceive) return false;
  if (!tagged) return false;
  const source = route?.source;
  const originalChain = route?.recovery?.config?.supportedEvmChains?.[source?.network ?? '']?.chainId;
  const sponsor = operation?.review.accounts?.evmAddress;
  const sameAddress = (value: unknown): boolean =>
    typeof value === 'string' &&
    isAddress(value, { strict: false }) &&
    value.toLowerCase() === ref.sponsorAddress.toLowerCase();
  const rowScope = sameAddress(inputs.sourceAddress) && inputs.sourceChainId === ref.chainId;
  const originalScope = originalReceive && sameAddress(sponsor) && originalChain === ref.chainId;
  if (!rowScope && !originalScope) return false;
  // A positively bound source with conflicting or missing token identity cannot prove this shared lock unrelated.
  if (
    !originalReceive ||
    !source ||
    (inputs.sourceChainId !== undefined && originalChain !== undefined && inputs.sourceChainId !== originalChain) ||
    (typeof sponsor === 'string' &&
      typeof inputs.sourceAddress === 'string' &&
      inputs.sourceAddress.toLowerCase() !== sponsor.toLowerCase())
  )
    return true;
  const target = compactLockToken(ref.lockId).toLowerCase();
  if (source.kind === 'native') return target === '0x0000000000000000000000000000000000000000';
  if (source.kind === 'erc20' && typeof source.address === 'string' && isAddress(source.address, { strict: false }))
    return source.address.toLowerCase() === target;
  return true;
}

async function assertLegacyLockAvailable(ref: CompactLockRef): Promise<void> {
  const rows = await Repo.transactions.where('type').equals('bridged-receive').toArray();
  if (rows.some(row => protectedSourceOnLock(row, ref)))
    throw new LockedDepositError('notRecoverable', 'This lock contains a protected wallet operation.');
}

/** The locked deposit of a history row when the row is a locked deposit in the lock of `ref`, else undefined. */
function lockedDepositOn(
  row: { type: string; restoredFromBackup?: boolean; recovered?: boolean; extraInputs?: IBridgedReceiveExtraInputs },
  ref: CompactLockRef
): IEpochLockedDeposit | undefined {
  const inputs = row.type === 'bridged-receive' ? row.extraInputs : undefined;
  const lock = inputs?.epochLockedDeposit;
  if (hasBridgeOperation(row) || row.recovered || inputs === undefined || lock === undefined || !isOnLock(lock, ref))
    return undefined;
  if (epochLockedDepositState(lock, inputs.phase, row.restoredFromBackup === true) !== 'locked') return undefined;
  return lock;
}

/**
 * Merge withdrawal progress into every locked deposit in the lock of `ref`. The Compact keeps one balance and one
 * forced withdrawal per sponsor, token and chain, so a withdrawal applies to all deposits in the lock. Write nothing
 * to a row that is not a locked deposit (a retry or a withdrawal finished it, or it was restored). Return the number
 * of rows that changed.
 */
export async function patchLockedDepositsOnLock(
  ref: CompactLockRef,
  patch: (lock: IEpochLockedDeposit) => LockedDepositPatch
): Promise<number> {
  let written = 0;
  await Repo.transactions
    .where('type')
    .equals('bridged-receive')
    .modify(tx => {
      const inputs: IBridgedReceiveExtraInputs | undefined = tx.extraInputs;
      const lock = lockedDepositOn(tx, ref);
      if (inputs === undefined || lock === undefined) return;
      tx.extraInputs = { ...inputs, epochLockedDeposit: { ...lock, ...patch(lock) } };
      written += 1;
    });
  return written;
}

/** The locked deposits in the lock of `ref`, each with its row id. */
export async function lockedDepositsOnLock(ref: CompactLockRef): Promise<{ id: string; lock: IEpochLockedDeposit }[]> {
  const rows = await Repo.transactions.where('type').equals('bridged-receive').toArray();
  return rows.flatMap(row => {
    const lock = lockedDepositOn(row, ref);
    return lock === undefined ? [] : [{ id: row.id, lock }];
  });
}

/**
 * The row that Retry bridge can register again for the lock of `ref`: a locked deposit that still holds the refused
 * intent. Undefined when no row has one.
 */
export async function findRetryableLockedDeposit(ref: CompactLockRef): Promise<string | undefined> {
  return retryableLockedDepositId(await lockedDepositsOnLock(ref));
}

/** The id of the first of `deposits`, as `lockedDepositsOnLock` returns them, that still holds the refused intent. */
export function retryableLockedDepositId(
  deposits: readonly { id: string; lock: IEpochLockedDeposit }[]
): string | undefined {
  return deposits.find(({ lock }) => lock.taskTypeString !== '' && Object.keys(lock.intentData).length > 0)?.id;
}

/**
 * Record that a forced withdrawal is on for the lock of `ref`: on its locked rows when it has some, else in the
 * storage record of the lock. Keep the first enable time.
 */
async function recordWithdrawalStarted(ref: CompactLockRef, withdrawableAt: number | undefined): Promise<void> {
  const written = await patchLockedDepositsOnLock(ref, lock => ({
    withdrawEnabledAt: lock.withdrawEnabledAt ?? nowSec(),
    withdrawableAt
  }));
  if (written > 0) return;
  const stored = await readForcedWithdrawalRecord(ref);
  await writeForcedWithdrawalRecord(ref, { enabledAt: stored?.enabledAt ?? nowSec(), withdrawableAt });
}

/** Record that no forced withdrawal is on for the lock of `ref`. */
async function recordWithdrawalStopped(ref: CompactLockRef): Promise<void> {
  await patchLockedDepositsOnLock(ref, () => ({ withdrawEnabledAt: undefined, withdrawableAt: undefined }));
  await clearForcedWithdrawalRecord(ref);
}

/**
 * Record that the wallet read the lock of `ref` empty, with no withdrawal of its own on record. Every locked row of
 * the lock leaves Deposit locked. This claims nothing about where the funds went, so no withdrawal field is set.
 */
export async function recordLockEmpty(ref: CompactLockRef): Promise<void> {
  const emptiedAt = nowSec();
  await patchLockedDepositsOnLock(ref, () => ({ emptiedAt }));
  await clearForcedWithdrawalRecord(ref);
}

/**
 * Read the lock balance of the sponsor and check it before anything changes. A failed read refuses as
 * `balanceUnreadable`, which is retryable and writes nothing. The balance of another lock, and a balance below
 * `minimum`, refuse as `depositMissing` and write nothing. A zero balance of the right lock is the chain's answer:
 * mark its rows empty, then refuse as `depositMissing`.
 */
async function readCheckedLockBalance(
  sdk: EpochIntentSDK,
  sponsor: Address,
  ref: CompactLockRef,
  tokenAddress: string,
  minimum: bigint
): Promise<bigint> {
  const balance = await readCompactLockBalance(sdk, sponsor, tokenAddress);
  if (balance === undefined) {
    throw new LockedDepositError('balanceUnreadable', 'The lock balance could not be read. Try again.');
  }
  if (balance.lockId !== ref.lockId) {
    throw new LockedDepositError('depositMissing', 'The Compact no longer holds this deposit.');
  }
  if (balance.balance === 0n) {
    await recordLockEmpty(ref);
    throw new LockedDepositError('depositMissing', 'The Compact no longer holds this deposit.');
  }
  if (balance.balance < minimum) {
    throw new LockedDepositError('depositMissing', 'The Compact no longer holds this deposit.');
  }
  return balance.balance;
}

function sponsorOf(ref: Pick<CompactLockRef, 'sponsorAddress'>): Address {
  if (!isAddress(ref.sponsorAddress)) {
    throw new LockedDepositError('notRecoverable', 'This deposit cannot be recovered from this wallet.');
  }
  return ref.sponsorAddress;
}

/** Enable the forced withdrawal of the lock unless it is on already. Return when it is due, in unix seconds. */
async function enableForcedWithdrawal(
  sdk: EpochIntentSDK,
  sponsor: Address,
  ref: CompactLockRef,
  sends: RecoverySends
): Promise<number | undefined> {
  let status = await sdk.getForcedWithdrawalStatus(sponsor, ref.lockId);
  if (status.status === 'Disabled') {
    await assertLegacyLockAvailable(ref);
    await sends.run(() => sdk.initateDepositWithdrawal(ref.lockId));
    status = await sdk.getForcedWithdrawalStatus(sponsor, ref.lockId);
  }
  const withdrawableAt = withdrawableAtOf(status);
  await recordWithdrawalStarted(ref, withdrawableAt);
  return withdrawableAt;
}

/**
 * Withdraw the whole balance of the lock to the sponsor once its forced withdrawal is due, and mark every locked row
 * in the lock withdrawn with the amount sent. Return the withdrawal transaction hash.
 */
async function withdrawWholeLock(
  sdk: EpochIntentSDK,
  sponsor: Address,
  ref: CompactLockRef,
  tokenAddress: string,
  sends: RecoverySends
): Promise<string> {
  const status = await sdk.getForcedWithdrawalStatus(sponsor, ref.lockId);
  switch (status.status) {
    case 'Disabled':
      // The chain decides: remove a recorded withdrawal that is off on chain, so the row can start one again.
      await recordWithdrawalStopped(ref);
      throw new LockedDepositError('withdrawalNotStarted', 'Start the withdrawal first.');
    case 'Pending':
      await recordWithdrawalStarted(ref, withdrawableAtOf(status));
      throw new LockedDepositError('withdrawalNotDue', 'The withdrawal is not due yet.');
    case 'Enabled':
    default:
      break;
  }
  const amount = await readCheckedLockBalance(sdk, sponsor, ref, tokenAddress, 1n);
  await assertLegacyLockAvailable(ref);
  const result = await sends.run(() => sdk.withdrawToken(ref.lockId, sponsor, amount.toString()));
  await patchLockedDepositsOnLock(ref, () => ({
    withdrawTxHash: result.transactionHash,
    withdrawnAmount: amount.toString(),
    withdrawnAt: nowSec()
  }));
  await clearForcedWithdrawalRecord(ref);
  return result.transactionHash;
}

/**
 * Start the forced withdrawal of a lock from the sponsor's wallet (the Settings recovery page). Return when it is due,
 * in unix seconds, or undefined when the chain does not report it yet.
 */
export async function startLockWithdrawal(ref: CompactLockRef): Promise<number | undefined> {
  await assertLegacyLockAvailable(ref);
  const sponsor = sponsorOf(ref);
  const sends = recoverySends();
  const { sdk } = await connectSponsorSdk(ref, getEpochAllocatorUrl(), sends);
  return enableForcedWithdrawal(sdk, sponsor, ref, sends);
}

/** Withdraw the whole balance of a lock to the sponsor once due (the Settings recovery page). Return the hash. */
export async function finishLockWithdrawal(ref: CompactLockRef): Promise<string> {
  await assertLegacyLockAvailable(ref);
  const sponsor = sponsorOf(ref);
  const sends = recoverySends();
  const { sdk } = await connectSponsorSdk(ref, getEpochAllocatorUrl(), sends);
  return withdrawWholeLock(sdk, sponsor, ref, compactLockToken(ref.lockId), sends);
}

/**
 * Stop the forced withdrawal of the lock of `ref`, then clear its records. Read the status first and send the write
 * only when a withdrawal is on: The Compact refuses a disable of a lock that has none. A failed status read throws
 * before any write.
 */
async function disableForcedWithdrawalIfOn(
  sdk: EpochIntentSDK,
  sponsor: Address,
  ref: CompactLockRef,
  sends: RecoverySends
): Promise<void> {
  const status = await sdk.getForcedWithdrawalStatus(sponsor, ref.lockId);
  if (status.status !== 'Disabled') {
    await assertLegacyLockAvailable(ref);
    await sends.run(() => sdk.disableForcedWithdrawal(ref.lockId));
  }
  await recordWithdrawalStopped(ref);
}

/**
 * Stop the forced withdrawal of a lock from the sponsor's wallet. While a forced withdrawal is on, the allocator
 * refuses new Fast bridge-ins of the lock's token from that address.
 */
export async function cancelLockWithdrawal(ref: CompactLockRef): Promise<void> {
  await assertLegacyLockAvailable(ref);
  const sponsor = sponsorOf(ref);
  const sends = recoverySends();
  const { sdk } = await connectSponsorSdk(ref, getEpochAllocatorUrl(), sends);
  await disableForcedWithdrawalIfOn(sdk, sponsor, ref, sends);
}

/**
 * Move a locked row back into delivery after a retry registered its deposit again under `intentNonce`. The row then
 * continues as a normal bridge-in: the reconciler polls the intent, and the consume of its note completes the row.
 * Return whether the row changed.
 */
export async function markEpochLockedDepositReallocated(
  id: string,
  intentNonce: string,
  epochAllocatorUrl: string
): Promise<boolean> {
  let written = false;
  await Repo.transactions.where({ id }).modify(tx => {
    const inputs: IBridgedReceiveExtraInputs | undefined = tx.extraInputs;
    const lock = inputs?.epochLockedDeposit;
    if (
      hasBridgeOperation(tx) ||
      tx.recovered ||
      tx.type !== 'bridged-receive' ||
      inputs === undefined ||
      lock === undefined
    )
      return;
    if (epochLockedDepositState(lock, inputs.phase, tx.restoredFromBackup === true) !== 'locked') return;
    tx.extraInputs = {
      ...inputs,
      phase: 'delivering',
      intentNonce,
      epochAllocatorUrl,
      error: undefined,
      errorId: undefined,
      epochLockedDeposit: { ...lock, reallocatedAt: nowSec(), withdrawEnabledAt: undefined, withdrawableAt: undefined }
    };
    tx.error = undefined;
    tx.rawError = undefined;
    written = true;
  });
  return written;
}

/**
 * Start the forced withdrawal of a locked deposit from the sponsor's wallet, then record when it is due. The Compact
 * lets the sponsor withdraw only after the lock's reset period. Return that time in unix seconds, or undefined when
 * the chain does not report it yet.
 */
export async function startLockedDepositWithdrawal(txId: string): Promise<number | undefined> {
  const { inputs, lock, sponsor } = await readLockedDeposit(txId);
  await assertLegacyLockAvailable(lock);
  const sends = recoverySends();
  const { sdk } = await connectSponsorSdk(lock, inputs.epochAllocatorUrl ?? getEpochAllocatorUrl(), sends);
  return enableForcedWithdrawal(sdk, sponsor, lock, sends);
}

/**
 * Withdraw a locked deposit to the sponsor once its forced withdrawal is due. Withdraw the whole balance of the lock:
 * a forced withdrawal applies to the lock, and the lock can also hold other deposits of the sponsor in this token.
 * Record the amount sent on the row. Return the withdrawal transaction hash.
 */
export async function finishLockedDepositWithdrawal(txId: string): Promise<string> {
  const { inputs, lock, sponsor } = await readLockedDeposit(txId);
  await assertLegacyLockAvailable(lock);
  const sends = recoverySends();
  const { sdk } = await connectSponsorSdk(lock, inputs.epochAllocatorUrl ?? getEpochAllocatorUrl(), sends);
  return withdrawWholeLock(sdk, sponsor, lock, lock.tokenAddress, sends);
}

interface RegisteredCompact {
  compactData: unknown;
  witnessTypeString: string;
  claimHash: Hex;
  typehash: Hex;
  lockId: string;
}

/** Read the fields that the retry needs from the SDK's untyped `getCompactData` result. */
export function readCompactData(value: unknown): RegisteredCompact | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const compactData: unknown = Reflect.get(value, 'compactData');
  const witnessTypeString: unknown = Reflect.get(value, 'witnessTypeString');
  const claimHash: unknown = Reflect.get(value, 'claimHash');
  const typehash: unknown = Reflect.get(value, 'typehash');
  if (typeof compactData !== 'object' || compactData === null) return undefined;
  const id: unknown = Reflect.get(compactData, 'id');
  if (typeof witnessTypeString !== 'string' || !isHex(claimHash) || !isHex(typehash)) return undefined;
  if (typeof id !== 'bigint' && typeof id !== 'string') return undefined;
  return { compactData, witnessTypeString, claimHash, typehash, lockId: id.toString() };
}

/**
 * Build a compact over the locked amount with a fresh nonce from the allocator, and register its claim hash on The
 * Compact from the sponsor's wallet. The allocator accepts an allocation only for a claim that is registered on chain,
 * and the deposit registered only the claim of the refused nonce. No tokens move. A relay sponsor sends it with the
 * recovery claim of the lock.
 */
async function registerCompactAgain(
  lock: IEpochLockedDeposit,
  sponsor: Address,
  allocatorUrl: string,
  sends: RecoverySends,
  isRelay: boolean
): Promise<CompactRequest> {
  const walletClient = await sends.run(() =>
    buildEpochWalletClient(sponsor, {
      chainOverride: lock.chainId,
      ...(isRelay ? { relayHooks: recoveryHooks(lock, sends) } : {})
    })
  );
  const config: EpochIntentSDKConfig = { apiBaseUrl: allocatorUrl, walletClient };
  const compact = readCompactData(
    await getCompactData(config, {
      isNative: lock.isNative,
      sponsorAddress: sponsor,
      taskTypeString: lock.taskTypeString,
      intentData: { ...lock.intentData, tokenInAmount: lock.amount }
    })
  );
  if (compact === undefined || compact.lockId !== lock.lockId) {
    throw new LockedDepositError('lockMismatch', 'The new compact does not use the lock of this deposit.');
  }
  const chain = walletClient.chain ?? epochChain(lock.chainId);
  const compactAddress = await resolveCompactAddress(config, lock.chainId);
  await assertLegacyLockAvailable(lock);
  const hash = await sends.run(() =>
    walletClient.writeContract({
      address: compactAddress,
      abi: COMPACT_ABI,
      functionName: 'register',
      args: [compact.claimHash, compact.typehash],
      account: sponsor,
      chain
    })
  );
  await waitForEvmReceipt(hash, chain);
  return buildCreateAllocationRequest(config, compact.compactData, compact.witnessTypeString, lock.amount);
}

const REGISTRATION_LAG = /not (found on-chain|registered)/i;

/**
 * Submit the allocation. The allocator can read the chain a few blocks behind the registration, so retry while it
 * reports the claim as not registered.
 */
export async function submitWhenRegistered(
  sdk: Pick<EpochIntentSDK, 'submitAllocation'>,
  request: CompactRequest,
  {
    attempts = 6,
    delayMs = 2000,
    beforeSubmit
  }: { attempts?: number; delayMs?: number; beforeSubmit?: () => Promise<void> } = {}
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      await beforeSubmit?.();
      const submitted = await sdk.submitAllocation(request);
      return submitted.nonce;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!REGISTRATION_LAG.test(message) || attempt >= attempts) throw err;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * Register a locked deposit again with a fresh nonce, over the balance already in the lock, so the bridge continues
 * without a second deposit. Stop a forced withdrawal in progress first: the allocator refuses a lock while one is on.
 * Return the new intent nonce.
 */
export async function retryLockedDeposit(txId: string): Promise<string> {
  const { inputs, lock, sponsor } = await readLockedDeposit(txId);
  await assertLegacyLockAvailable(lock);
  const allocatorUrl = inputs.epochAllocatorUrl ?? getEpochAllocatorUrl();
  const sends = recoverySends();
  const { sdk, isRelay } = await connectSponsorSdk(lock, allocatorUrl, sends);
  // Read and check the balance first: a refusal here must leave a forced withdrawal that is on as it is.
  await readCheckedLockBalance(sdk, sponsor, lock, lock.tokenAddress, BigInt(lock.amount));
  await disableForcedWithdrawalIfOn(sdk, sponsor, lock, sends);
  const request = await registerCompactAgain(lock, sponsor, allocatorUrl, sends, isRelay);
  const nonce = await submitWhenRegistered(sdk, request, { beforeSubmit: () => assertLegacyLockAvailable(lock) });
  await markEpochLockedDepositReallocated(txId, nonce, allocatorUrl);
  await registerPendingBridgeIn(sponsor, nonce, {
    provider: 'epoch',
    sourceAmount: inputs.sourceAmount,
    sourceSymbol: inputs.sourceSymbol,
    intentNonce: nonce,
    evmTxHash: inputs.evmTxHash,
    bridgeReceiveTxId: txId,
    epochAllocatorUrl: allocatorUrl
  }).catch(err => console.warn('[epoch] registerPendingBridgeIn after retry failed', err));
  return nonce;
}
