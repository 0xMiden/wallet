import type { Proposal } from '@openzeppelin/miden-multisig-client';

import { assertSepoliaBurnCurrent, bridgeOperationOf, bridgeRequestHash, isSepoliaBurn } from 'lib/bridge/operation';
import type { ISwapExtraInputs, ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import type { RequestOrder } from 'lib/miden/sdk/apply-after-submit';
import { isPrivateSwapOrder } from 'lib/miden/swap/order-note-type';
import { withProposalStep } from 'lib/telemetry/crash-diagnostics';

import type { MultisigService } from './index';

export interface RebasedShortfallTarget {
  readonly faucetId: string;
  readonly amount: bigint;
}

export const OUTGOING_SPEND_TYPES: ReadonlySet<string> = new Set([
  'send',
  'swap',
  'bridged-send',
  'earn-deposit',
  'register-name'
]);

export function shortfallTargetOf(transaction: ITransaction): RebasedShortfallTarget | undefined {
  if (!OUTGOING_SPEND_TYPES.has(transaction.type)) return undefined;
  try {
    if (
      typeof transaction.faucetId !== 'string' ||
      transaction.faucetId.length === 0 ||
      transaction.amount === undefined
    ) {
      return undefined;
    }
    let amount = BigInt(transaction.amount);
    if (transaction.type === 'send') {
      const claimPacket = transaction.extraInputs?.claimPacket;
      if (claimPacket?.feeDustPerSlot && claimPacket.feeDustFaucetId) {
        const dustTotal = BigInt(claimPacket.feeDustPerSlot) * BigInt(claimPacket.slotCount);
        if (dustTotal > 0n) {
          // A cross-faucet fee-dust outflow cannot be represented by a single outgoing target.
          if (claimPacket.feeDustFaucetId !== transaction.faucetId) return undefined;
          amount += dustTotal;
        }
      }
    }
    return { faucetId: transaction.faucetId, amount };
  } catch {
    return undefined;
  }
}

/**
 * Proposes a wallet-built guarded request, re-bound to the current sync height (see
 * `MultisigService.createRebasedCustomProposal`), and persists the bytes it was proposed from:
 * signing and execution rebuild from `transaction.requestBytes`, so it must be these.
 *
 * Proposes once. A value-moving type meets Guardian backpressure by requeueing (#312), so only
 * a caller that must wait out a 409 in process (a bridged-send) wraps this in
 * `withGuardianConflictRetry`.
 *
 * `approvalExpirationDelta` is the Guardian expiration of #1081 for the types that carry one: the rebuild drops the
 * request's own delta, so it travels here instead.
 */
export const proposeRebased = async (
  service: MultisigService,
  transaction: ITransaction,
  requestBytes: Uint8Array,
  proposalType: string,
  approvalExpirationDelta?: number,
  onPersistFailed?: (proposal: Proposal) => Promise<void>
): Promise<Proposal> => {
  const recordsOrder = transaction.type === 'swap';
  const expectedOperation = isSepoliaBurn(transaction) ? bridgeOperationOf(transaction) : undefined;
  const binding = expectedOperation?.sepoliaBurn;
  const expectedOperationId = expectedOperation?.operationId;
  const expectedRevision = expectedOperation?.revision;
  const expectedNoteId = binding?.noteId;
  const expectedRequestHash = binding?.requestHash;
  const expectedUnlockId = binding?.unlockId;
  const expectedExpiresAt = binding?.expiresAt;
  if (binding) assertSepoliaBurnCurrent(transaction);
  const shortfallTarget = shortfallTargetOf(transaction);
  const options = {
    ...(recordsOrder && isPrivateSwapOrder(transaction) ? { privateOrder: true } : {}),
    ...(shortfallTarget ? { shortfallTarget } : {}),
    ...(binding ? { reviewedBurnNote: expectedNoteId } : {})
  };
  // The rebuild keeps the same order note, so a private order is read off it as it was at the build.
  const rebased =
    Object.keys(options).length > 0
      ? await service.createRebasedCustomProposal(requestBytes, proposalType, approvalExpirationDelta, options)
      : await service.createRebasedCustomProposal(requestBytes, proposalType, approvalExpirationDelta);
  // Only the SDK rebase can change request bytes. It checked the sole output note in its hold.
  // Persist the new hash beside those exact bytes before mutating the caller's in-memory copies.
  const nextRequestHash = binding ? bridgeRequestHash(rebased.requestBytes) : undefined;
  // The proposal exists by now: a failure here never means none was made.
  try {
    await withProposalStep('rebased_request_persist', async () => {
      const updated = await Repo.transactions.where({ id: transaction.id }).modify(t => {
        if (binding) {
          const operation = bridgeOperationOf(t);
          if (
            !operation?.sepoliaBurn ||
            operation.operationId !== expectedOperationId ||
            operation.revision !== expectedRevision ||
            operation.sepoliaBurn.noteId !== expectedNoteId ||
            operation.sepoliaBurn.unlockId !== expectedUnlockId ||
            operation.sepoliaBurn.expiresAt !== expectedExpiresAt ||
            operation.sepoliaBurn.requestHash !== expectedRequestHash ||
            !t.requestBytes ||
            bridgeRequestHash(t.requestBytes) !== expectedRequestHash
          )
            throw new Error('Bridge operation identity changed');
          operation.sepoliaBurn.requestHash = nextRequestHash!;
        }
        t.requestBytes = rebased.requestBytes;
        if (recordsOrder) t.extraInputs = withRequestOrder(t.extraInputs, rebased.order);
      });
      if (updated !== 1) {
        throw new Error(binding ? 'Bridge operation identity changed' : 'Transaction row missing for rebased proposal');
      }
    });
  } catch (error) {
    await onPersistFailed?.(rebased.proposal);
    throw error;
  }
  if (binding) binding.requestHash = nextRequestHash!;
  transaction.requestBytes = rebased.requestBytes;
  if (recordsOrder) transaction.extraInputs = withRequestOrder(transaction.extraInputs, rebased.order);
  return rebased.proposal;
};

/**
 * A swap row's `extraInputs` recording `order` as the order of the request bytes written with them (`requestOrder`),
 * or without a record when no order was read off those bytes: a record left from other bytes would describe a request
 * the row no longer holds. Called only in the write that stores the bytes, and on the in-memory row the completion
 * reads.
 */
export const withRequestOrder = (
  extraInputs: ISwapExtraInputs | undefined,
  order: RequestOrder | undefined
): ISwapExtraInputs | undefined => {
  if (extraInputs === undefined) return undefined;
  const { requestOrder: _replaced, ...rest } = extraInputs;
  return order === undefined ? rest : { ...rest, requestOrder: { orderId: order.orderId, noteId: order.orderNoteId } };
};
