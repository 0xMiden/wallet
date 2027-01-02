/**
 * Finds the failed Fast deposits whose funds are at their deposit address, and records it on the row. Activity then
 * shows "Not bridged" and not "Failed", with no read of its own.
 */
import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import { fetchRelayAccount } from 'lib/evm-relay/client';
import { assertRelayAccountMatches } from 'lib/evm-relay/guards';
import { lowerAddress } from 'lib/evm-relay/parse';
import { isRelayAccountAddress } from 'lib/evm-relay/source';
import type { IBridgedReceiveExtraInputs, IEpochLockedDeposit, ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { type BridgeConfigSnapshot, initBridgeConfig } from 'lib/remote-config/runtime';
import { selectRelayChain } from 'lib/remote-config/values';

import { epochLockedDepositState, nowSec } from './bridge-in-lock';
import { failedDepositTokenOf, failedEpochDepositOf, returnedUnitsOf } from './returned-deposit';

/** The wait after the first read of a row that found no funds. Each later wait is two times longer. */
const FIRST_WAIT_MS = 30_000;
const MAX_WAIT_MS = 30 * 60_000;

/** A row older than this is not read in the background. Its Activity page still reads it while it is open. */
const WATCH_MAX_AGE_SEC = 14 * 24 * 60 * 60;

const waits = new Map<string, { nextAt: number; waitMs: number }>();

const inputsOf = (row: ITransaction): IBridgedReceiveExtraInputs | undefined => row.extraInputs;

/** The lock that still holds the deposit of `row`, as the row says. */
function heldLockOf(row: ITransaction): IEpochLockedDeposit | undefined {
  const inputs = inputsOf(row);
  const lock = inputs?.epochLockedDeposit;
  return epochLockedDepositState(lock, inputs?.phase, row.restoredFromBackup === true) === 'locked' ? lock : undefined;
}

/**
 * Record that the wallet read the funds of the failed deposit `txId` at its deposit address. It writes one time, and
 * never on a row whose lock still holds the deposit.
 */
export async function recordFundsAtSource(txId: string): Promise<void> {
  let changed = false;
  await Repo.transactions.where({ id: txId }).modify(row => {
    const inputs = inputsOf(row);
    if (inputs === undefined || inputs.fundsAtSourceAt !== undefined) return false;
    if (failedEpochDepositOf(row) === null || heldLockOf(row) !== undefined) return false;
    row.extraInputs = { ...inputs, fundsAtSourceAt: nowSec() };
    changed = true;
    return undefined;
  });
  if (changed) signalTransactionCompleted();
}

/**
 * True when the chain says that `lock` is empty: its rows then leave Deposit locked. A failed read is not an answer, and
 * a lock with a withdrawal on is left to the withdrawal.
 */
async function settleEmptyLock(lock: IEpochLockedDeposit): Promise<boolean> {
  const sponsor = lowerAddress(lock.sponsorAddress);
  if (sponsor === null || lock.withdrawEnabledAt !== undefined) return false;
  const { readCompactLockState } = await import('./bridge-in-lock-scan');
  const { balance } = await readCompactLockState(lock.chainId, sponsor, BigInt(lock.lockId));
  if (balance !== 0n) return false;
  const { recordLockEmpty } = await import('./bridge-in-recovery');
  await recordLockEmpty(lock);
  return true;
}

async function checkRow(row: ITransaction, snapshot: BridgeConfigSnapshot): Promise<void> {
  const deposit = failedEpochDepositOf(row);
  if (deposit === null) return;
  const address = lowerAddress(deposit.sourceAddress);
  const chain = selectRelayChain(snapshot, deposit.sourceChainId);
  const token = failedDepositTokenOf(snapshot, deposit);
  if (address === null || chain === null || token === null) return;

  const account = await fetchRelayAccount({ chainId: chain.chainId, address, tokens: [token.address] });
  assertRelayAccountMatches(account, chain, address);
  const balance = account.balances.find(entry => entry.token.toLowerCase() === token.address)?.balance;
  if (balance === undefined || returnedUnitsOf(balance, deposit, token.decimals) === null) return;

  const lock = heldLockOf(row);
  if (lock !== undefined && !(await settleEmptyLock(lock))) return;
  await recordFundsAtSource(row.id);
}

/** A failed Fast deposit from a deposit address of this wallet, with nothing recorded and no wait left. */
function isDue(row: ITransaction, now: number): boolean {
  const deposit = failedEpochDepositOf(row);
  return (
    deposit !== null &&
    inputsOf(row)?.fundsAtSourceAt === undefined &&
    row.initiatedAt > now / 1000 - WATCH_MAX_AGE_SEC &&
    (waits.get(row.id)?.nextAt ?? 0) <= now &&
    isRelayAccountAddress(deposit.sourceAddress)
  );
}

/**
 * One pass over the failed Fast deposits: read the balance of each deposit address that is due, and record the funds
 * that are there. The app-root `BridgeIntentWatcher` runs it. A failed read waits like a read that found nothing.
 */
export async function recordReturnedDeposits(now = Date.now()): Promise<void> {
  const rows = await Repo.transactions
    .where('type')
    .equals('bridged-receive')
    .filter(row => isDue(row, now))
    .toArray();
  if (rows.length === 0) return;
  const snapshot = await initBridgeConfig();
  for (const row of rows) {
    const waitMs = waits.get(row.id)?.waitMs ?? FIRST_WAIT_MS;
    waits.set(row.id, { nextAt: now + waitMs, waitMs: Math.min(waitMs * 2, MAX_WAIT_MS) });
    await checkRow(row, snapshot).catch((error: unknown) => {
      console.warn('[epoch] returned deposit check failed', row.id, error);
    });
  }
}
