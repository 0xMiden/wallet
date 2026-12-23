/**
 * Follows the private bridges of this wallet. `BridgeIntentWatcher` calls it from the one visible wallet page.
 *
 * It makes no request while a release waits, because nothing can change then and each request shows the service that
 * the wallet is open. It reads the service from the release time on, with a growing delay. After the release it reads
 * the public withdrawal files by the ID of the burn. It never asks the Miden node about the burn or about the nullifier
 * of the private note: that node also syncs the account, and could then connect the two.
 */
import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import { type IBridgedSendExtraInputs, type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { applyVerifiedLanding, reportVerifiedLanding } from 'lib/miden/transaction/helper';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { getPrivateBridgeConfig } from 'lib/remote-config/values';
import { needsUsdcxDestinationCheck, pollUsdcxDestination } from 'lib/usdcx/destination-status';
import { readUsdcxWithdrawal } from 'lib/usdcx/withdrawal-status-api';

import { getRelease } from './client';
import type { PrivateBridgeRecord } from './record';
import {
  isPrivateBridgeRow,
  isPrivateBridgeSettled,
  type PrivateBridgeChange,
  privateBridgeOf,
  privateBridgeStateOf,
  takeBackRowsOf,
  withPrivateBridgeChange
} from './row';

/** The release needs some seconds after its time, so an earlier read gives nothing. */
export const FIRST_CHECK_AFTER_MS = 20_000;
const HOUR_MS = 60 * 60 * 1000;

/** The delay until the next read, by the time since the release time. */
function checkIntervalMs(sinceReleaseMs: number): number {
  if (sinceReleaseMs < 10 * 60 * 1000) return 15_000;
  if (sinceReleaseMs < HOUR_MS) return 60_000;
  if (sinceReleaseMs < 24 * HOUR_MS) return 10 * 60 * 1000;
  return HOUR_MS;
}

const checkedAt = new Map<string, number>();

function isCheckDue(txId: string, releaseAt: number, now: number): boolean {
  if (now < releaseAt + FIRST_CHECK_AFTER_MS) return false;
  const last = checkedAt.get(txId);
  if (last !== undefined && now >= last && now - last < checkIntervalMs(now - releaseAt)) return false;
  checkedAt.set(txId, now);
  return true;
}

/** Writes what the service or the network showed. A release also proves that the private note landed. */
async function record(row: ITransaction, change: PrivateBridgeChange): Promise<void> {
  let landed: ITransaction | undefined;
  let changed = false;
  await Repo.transactions.where({ id: row.id }).modify(tx => {
    const extraInputs = withPrivateBridgeChange(tx, change);
    if (extraInputs === undefined) return false;
    tx.extraInputs = extraInputs;
    changed = true;
    const inDoubt = tx.status === ITransactionStatus.Failed || tx.status === ITransactionStatus.Unconfirmed;
    if (change.status === 'released' && inDoubt && !tx.restoredFromBackup) {
      applyVerifiedLanding(tx, { displayMessage: 'Private bridge started', displayIcon: 'SEND' });
      landed = tx;
    }
    return undefined;
  });
  if (landed) reportVerifiedLanding(landed);
  else if (changed && !row.restoredFromBackup) signalTransactionCompleted();
}

/**
 * The service to ask without an action of the user. A restored row can come from a file of someone else, so its URL
 * counts only when it is also the URL of the document.
 */
function serviceUrlOf(row: ITransaction, { serviceUrl }: PrivateBridgeRecord): string | undefined {
  return !row.restoredFromBackup || getPrivateBridgeConfig()?.baseUrl === serviceUrl ? serviceUrl : undefined;
}

type FileNetwork = Parameters<typeof readUsdcxWithdrawal>[0];
const fileNetworkOf = (network: string): FileNetwork | undefined => {
  switch (network) {
    case 'mainnet':
    case 'testnet':
      return network;
    default:
      return undefined;
  }
};

/** True when the public withdrawal files name the burn, thus the USDCx faucet took it. */
async function burnIsPublished({ network, burnNoteId }: PrivateBridgeRecord): Promise<boolean> {
  const files = fileNetworkOf(network);
  return files !== undefined && (await readUsdcxWithdrawal(files, burnNoteId)) !== undefined;
}

async function followRelease(row: ITransaction, bridge: PrivateBridgeRecord): Promise<void> {
  const baseUrl = serviceUrlOf(row, bridge);
  // A failed read is not a result: the service can be down, or it forgot the release after 24 hours.
  const state =
    baseUrl === undefined ? undefined : await getRelease(bridge.releaseId, { baseUrl }).catch(() => undefined);
  if (state && state.status !== 'scheduled') await record(row, { status: state.status, failure: state.failure });
  if (state === undefined && (await burnIsPublished(bridge))) await record(row, { status: 'released' });
}

async function followPayout(row: ITransaction, bridge: PrivateBridgeRecord): Promise<void> {
  const extra: IBridgedSendExtraInputs = row.extraInputs;
  if (extra.usdcxBurn?.phase === 'pending') {
    if (!(await burnIsPublished(bridge))) return;
    await Repo.transactions.where({ id: row.id }).modify(tx => {
      const current: IBridgedSendExtraInputs = tx.extraInputs;
      if (current.usdcxBurn?.phase !== 'pending') return false;
      tx.extraInputs = { ...current, usdcxBurn: { ...current.usdcxBurn, phase: 'confirmed', confirmedAt: Date.now() } };
      return undefined;
    });
  }
  const confirmed = await Repo.transactions.where({ id: row.id }).first();
  if (confirmed) await pollUsdcxDestination(confirmed);
}

async function follow(row: ITransaction, now: number): Promise<void> {
  const bridge = privateBridgeOf(row);
  if (!bridge || bridge.network !== getEffectiveNetworkName()) return;
  const state = privateBridgeStateOf(row, await takeBackRowsOf(bridge), now);
  if (state === undefined) return;
  if (state.kind === 'taken_back' && bridge.status !== 'taken_back') {
    await record(row, { status: 'taken_back' });
    return;
  }
  const extra: IBridgedSendExtraInputs = row.extraInputs;
  // Circle can give the hash of its transaction after it confirms the payout.
  const hashIsOpen =
    state.kind === 'paid' && extra.usdcxBurn !== undefined && needsUsdcxDestinationCheck(extra.usdcxBurn);
  if (isPrivateBridgeSettled(state) && !hashIsOpen) {
    checkedAt.delete(row.id);
    return;
  }
  if (state.kind === 'sending' || !isCheckDue(row.id, bridge.body.releaseAt, now)) return;
  switch (bridge.status) {
    case 'released':
      return followPayout(row, bridge);
    case 'cancelled':
      return;
    case 'failed':
      // Only this failure can come before a payment: the service got no answer for its last submit.
      if (bridge.failure === 'gave_up' && (await burnIsPublished(bridge))) await record(row, { status: 'released' });
      return;
    default:
      return followRelease(row, bridge);
  }
}

export async function reconcilePrivateBridges(now = Date.now()): Promise<void> {
  const rows = await Repo.transactions.where('type').equals('bridged-send').filter(isPrivateBridgeRow).toArray();
  await Promise.all(
    rows.map(row =>
      // One failing read must not stop the other rows. The error can name the burn, so it is not logged.
      follow(row, now).catch(() => console.warn('[private-bridge] a status read failed', row.id))
    )
  );
}

/** Test seam. */
export const _resetPrivateBridgeTrackingForTest = (): void => checkedAt.clear();
