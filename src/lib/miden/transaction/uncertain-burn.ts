// Cycle-free leaf predicate for uncertain Sepolia burns, shared by cancel.ts and index.ts
// without pulling retry.ts into cancel.ts.
import { bridgeOperationOf, isSepoliaBurn } from 'lib/bridge/operation';

import {
  isOutcomeUnconfirmed,
  isSubmitOutcomeUnknown,
  PROOF_FRESHNESS_UNKNOWN_ERROR,
  STALE_PROOF_ERROR
} from './constants';
import { isUnresolvedEntry } from './verdict-rules';
import { ITransaction, ITransactionStatus } from '../db/types';

export const endedUnsent = (tx: ITransaction): boolean =>
  (tx.error === STALE_PROOF_ERROR ||
    tx.error === PROOF_FRESHNESS_UNKNOWN_ERROR ||
    tx.preSubmitKill === true ||
    tx.preSubmitStop === true) &&
  !(tx.submitEvidence ?? []).some(isUnresolvedEntry);

const legacySepoliaRetry = (row: ITransaction): boolean =>
  row.firstInitiatedAt !== undefined &&
  !!row.requestBytes?.length &&
  row.attemptId === undefined &&
  !row.submitEvidence?.length &&
  !endedUnsent(row) &&
  isSepoliaBurn(row) &&
  !bridgeOperationOf(row)?.sepoliaBurn;

/** A previous source can still land. A recorded pre-submit stop or a node verdict takes precedence. */
export const hasPendingBridgeSubmit = (row: ITransaction): boolean =>
  row.neverCommittedAt === undefined &&
  (row.submitEvidence?.some(isUnresolvedEntry) === true ||
    (row.mayHaveSubmitted === true && !row.submitEvidence?.length) ||
    (row.transactionId !== undefined && isSepoliaBurn(row)) ||
    legacySepoliaRetry(row));

/** A Queued Sepolia burn that still carries pending submit evidence and must be restored to Unconfirmed, never expired. */
export const queuedUncertainBurn = (row: ITransaction): boolean =>
  row.status === ITransactionStatus.Queued && isSepoliaBurn(row) && hasPendingBridgeSubmit(row);

/** True for a Sepolia burn that UI surfaces should not offer Retry on because nothing remains to reconcile. */
export const isDefinitivelyUnretryableSepoliaBurn = (tx: ITransaction | undefined): boolean =>
  tx !== undefined &&
  tx.type === 'bridged-send' &&
  isSepoliaBurn(tx) &&
  (tx.neverCommittedAt !== undefined ||
    (!hasPendingBridgeSubmit(tx) && !isOutcomeUnconfirmed(tx) && (!isSubmitOutcomeUnknown(tx) || endedUnsent(tx))));
