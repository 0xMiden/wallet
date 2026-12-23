import { Note, NoteArray, TransactionRequestBuilder } from '@miden-sdk/miden-sdk/lazy';
import { hexToBytes } from 'viem';

import { randomFeeSalt } from 'lib/miden/sdk/helpers';
import { retireWasmClientForUnheldTrap } from 'lib/miden/sdk/miden-client';
import { soleOwnOutputNoteId } from 'lib/miden/sdk/own-output-request';
import { isWasmTrap } from 'lib/miden/sdk/wasm-handle';
import type { SpendingLimitAuthorization } from 'lib/miden/spending-limits/types';
import { initiatePrivateBridgeTransaction } from 'lib/miden/transaction/initiate';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { MAX_PRIVATE_BRIDGE_HOURS } from 'lib/remote-config/schema';
import { isDelegateProofEnabled } from 'lib/settings/helpers';
import { readUsdcxBurnPrice } from 'lib/usdcx/burn-price';

import { BURN_PRICE_MARGIN, buildPrivateBridgeOut, PASSTHROUGH_FEE } from './bridge-out';
import { PrivateBridgeError } from './errors';
import { type PrivateBridgeRecord, privateBridgeTotal } from './record';

const MINUTE_MS = 60_000;
/** The service refuses a longer wait. One minute stays free for the time between this clock and the service. */
const LONGEST_WAIT_MS = MAX_PRIVATE_BRIDGE_HOURS * 60 * MINUTE_MS - MINUTE_MS;
/**
 * The random part of the wait. Without it, a burn exactly N hours after a private note shows the choice of the user.
 * A quarter of the choice hides the burn among those of a period that is proportional to the wait, and the user still
 * gets approximately the time that the screen showed. The least part is some blocks, so that no release is on the hour.
 */
const RANDOM_SHARE = 0.25;
const LEAST_RANDOM_MS = 5 * MINUTE_MS;
/** The random period is not shorter than this, also for a choice near the limit. A choice of one hour gives it. */
const LEAST_PERIOD_MS = 10 * MINUTE_MS;

/** A random number from 0 (included) to 1 (not included), from the cryptographic RNG. */
function randomFraction(): number {
  const [value = 0] = crypto.getRandomValues(new Uint32Array(1));
  return value / 2 ** 32;
}

/**
 * The release time for a wait of `hours`: the choice plus 5 minutes to 25%. For a choice near the limit the period
 * moves earlier, so that it stays inside the limit and stays random.
 */
export function releaseTimeFor(hours: number, now = Date.now(), fraction = randomFraction()): number {
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_PRIVATE_BRIDGE_HOURS) {
    throw new PrivateBridgeError('release_time_invalid');
  }
  const choice = hours * 60 * MINUTE_MS;
  const latest = Math.min(choice + Math.max(choice * RANDOM_SHARE, LEAST_RANDOM_MS + LEAST_PERIOD_MS), LONGEST_WAIT_MS);
  const earliest = Math.min(choice + LEAST_RANDOM_MS, latest - LEAST_PERIOD_MS);
  return Math.floor(now + earliest + (latest - earliest) * fraction);
}

/** The costs of a private bridge in USDCx base units. The network fee of the send comes on top (`useNetworkFeeEstimate`). */
export interface PrivateBridgeCosts {
  /** What the burn has. Circle takes its own fee from it. */
  amount: bigint;
  /** The network fee of the transaction that makes the burn. */
  passthroughFee: bigint;
  /**
   * What the burn pays to the USDCx faucet. It is ten times the price of now, because the price can go up during the
   * wait. A take-back returns it. After the release, the faucet keeps it, also the part above the price.
   */
  sponsorship: bigint;
  /** What leaves the account, without the network fee of the send. A take-back returns all of it. */
  total: bigint;
}

export async function readPrivateBridgeCosts(amount: bigint): Promise<PrivateBridgeCosts> {
  await ensureSdkWasmReady();
  const sponsorship = (await readUsdcxBurnPrice()) * BURN_PRICE_MARGIN;
  return { amount, passthroughFee: PASSTHROUGH_FEE, sponsorship, total: amount + PASSTHROUGH_FEE + sponsorship };
}

/** The request that sends exactly the private note of the record. It makes no new note. */
export function buildPrivateSendRequest(record: Pick<PrivateBridgeRecord, 'body' | 'noteId'>): Uint8Array {
  try {
    const note = Note.deserialize(hexToBytes(`0x${record.body.note}`));
    const request = new TransactionRequestBuilder()
      .withOwnOutputNotes(new NoteArray([note]))
      .withFeeConversionSalt(randomFeeSalt())
      .build();
    if (soleOwnOutputNoteId(request) !== record.noteId) throw new PrivateBridgeError('verification_failed');
    return request.serialize();
  } catch (error) {
    if (isWasmTrap(error)) retireWasmClientForUnheldTrap(error);
    throw error;
  }
}

export interface InitiatePrivateBridgeArgs {
  senderPublicKey: string;
  /** What the burn has, in USDCx base units. */
  amount: bigint;
  destinationAddress: string;
  destinationChainId: number;
  /** The wait that the user chose. The random part comes on top. */
  hours: number;
  /** The costs that the user saw. A higher total is refused. */
  reviewed: PrivateBridgeCosts;
  spendingLimitAuthorization?: SpendingLimitAuthorization;
  signal?: AbortSignal;
}

/**
 * Builds the private bridge-out and queues its row, with the record in the same write. It gives the ID of the row. No
 * money moves here. Call it outside `withWasmClientLock`, and wake the transaction loop after it, as for each send.
 */
export async function initiatePrivateBridge(args: InitiatePrivateBridgeArgs): Promise<string> {
  const { senderPublicKey, amount, destinationAddress, destinationChainId, hours, reviewed, signal } = args;
  const record = await buildPrivateBridgeOut({
    senderPublicKey,
    amount,
    destinationAddress,
    destinationChainId,
    releaseAt: releaseTimeFor(hours),
    signal
  });
  if (amount !== reviewed.amount || privateBridgeTotal(record) > reviewed.total) {
    throw new PrivateBridgeError('cost_changed');
  }
  return initiatePrivateBridgeTransaction(
    senderPublicKey,
    record,
    buildPrivateSendRequest(record),
    isDelegateProofEnabled(),
    args.spendingLimitAuthorization
  );
}
