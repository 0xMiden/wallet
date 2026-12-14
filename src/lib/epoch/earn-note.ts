import {
  initiateEarnDepositTransaction,
  requestSWTransactionProcessing,
  startBackgroundTransactionProcessing,
  waitForTransactionCompletion
} from 'lib/miden/activity';
import * as Repo from 'lib/miden/repo';
import {
  isSpendingLimitPriceUnavailable,
  type SpendingLimitAuthorization,
  spendingLimitAssessmentFromError
} from 'lib/miden/spending-limits/types';
import { NoteTypeEnum } from 'lib/miden/types';
import { isExtension } from 'lib/platform';
import { awaitWithAbort, isAbortError, throwIfAborted } from 'lib/shared/abort';

import { buildEpochCollateralRequestBytes } from './collateral-note';
import { ifHextoBech32, type BridgeNoteDeps } from './miden-note';

export interface CreateEarnP2IDENoteArgs {
  senderAccountId: string;
  faucetId: string;
  /** Collateral amount in faucet base units (decimal string from the Epoch SDK callback). */
  amount: string;
  /** Epoch allocator account the P2IDE collateral note is sent to. */
  allocatorId: string;
  /** SDK-supplied RELATIVE reclaim window - used exactly as provided (never hardcoded). */
  recallBlocks: number;
  /** SDK-supplied mandate-binding felts - written verbatim as the note attachment. */
  bindingAttachmentFelts: bigint[];
  /** 0x EVM address that owns the resulting lending position - recorded on the row. */
  evmRecipient: string;
  /** Epoch market identifier (`PROTOCOL:chainId:token`) - recorded on the row. */
  marketUid: string;
  deps: BridgeNoteDeps;
  /** Runs synchronously before Dexie row commit when live context/signal validation applies. */
  beforeCommit?: () => void;
  /** Runs synchronously after `Repo.transactions.add` inside Dexie `'rw'` to lock pre-row abort. */
  onRowCommitting?: () => void;
  /** Fired the instant the `earn-deposit` row is created (before proving/submit). */
  onRowCreated?: (txId: string) => void;
  spendingLimitAuthorization?: SpendingLimitAuthorization;
  allocatorUrl?: string;
  /** Protocol string a deposit hashes. Stored on the row with `chainId`. */
  protocol?: '1delta' | 'dummy-lending';
  /** Chain of the Earn market the deposit opens. */
  chainId?: number;
  /** Pre-row cancellation signal. Disarmed once `initiateEarnDepositTransaction` persists the row. */
  signal?: AbortSignal;
}

/**
 * Earn-side P2IDE note creator. Wired to the Epoch SDK's `createMidenP2IDENote`
 * callback for the lending-deposit intent - the same mechanics as
 * `createBridgeP2IDENote`, but it queues a dedicated `earn-deposit` activity row
 * instead of a `bridged-send`:
 *
 * - SDK passes the faucet, collateral amount, the allocator's Miden account id,
 *   the reclaim window (`recallBlocks`, allocator minimum + SDK buffer), and the
 *   mandate-binding attachment felts (smallocator PR #38 - the allocator rejects
 *   notes whose attachment doesn't commit to the intent mandate).
 * - The public P2IDE note (with the binding attachment) is built HERE via
 *   `buildEpochCollateralRequestBytes` and persisted on the row as
 *   `requestBytes`, so both the standard pipeline (`newTransaction`) and the
 *   guardian custom-proposal path submit the exact same note.
 * - Service worker (extension) or in-page background processor (mobile/desktop)
 *   prove + submit the tx.
 * - We wait via Dexie liveQuery, then read the committed `outputNoteIds[0]` off the
 *   tx record and hand it back to the SDK.
 */
export async function createEarnP2IDENote(
  args: CreateEarnP2IDENoteArgs
): Promise<{ success: boolean; noteId?: string; txId?: string }> {
  const {
    senderAccountId,
    faucetId,
    amount,
    allocatorId,
    recallBlocks,
    bindingAttachmentFelts,
    evmRecipient,
    marketUid,
    deps,
    beforeCommit,
    onRowCommitting,
    onRowCreated,
    spendingLimitAuthorization,
    signal
  } = args;
  let rowCreated = false;
  try {
    throwIfAborted(signal);
    console.log('[epoch] creating earn note with', { senderAccountId, faucetId, amount, allocatorId, recallBlocks });
    const { requestBytes, noteId: builtNoteId } = await awaitWithAbort(
      buildEpochCollateralRequestBytes({
        senderAccountId,
        allocatorId,
        faucetId,
        amount: BigInt(amount),
        recallBlocks,
        bindingAttachmentFelts,
        signal
      }),
      signal
    );
    throwIfAborted(signal);
    const txId = await initiateEarnDepositTransaction(
      ifHextoBech32(senderAccountId),
      BigInt(amount),
      evmRecipient,
      marketUid,
      ifHextoBech32(faucetId),
      {
        recipientId: ifHextoBech32(allocatorId),
        noteType: NoteTypeEnum.Public,
        recallBlocks
      },
      // Delegate to the remote prover - local proving this Guardian P2IDE note
      // OOMs the service worker / WebView and restarts the wallet mid-submit.
      true,
      requestBytes,
      builtNoteId,
      spendingLimitAuthorization,
      args.allocatorUrl,
      args.protocol,
      args.chainId,
      signal || onRowCommitting || beforeCommit ? { signal, onRowCommitting, beforeCommit } : undefined
    );

    // Row exists now (Queued) - disarm pre-row cancellation and let the caller navigate before proving.
    rowCreated = true;
    onRowCreated?.(txId);

    if (isExtension()) {
      requestSWTransactionProcessing();
    } else {
      startBackgroundTransactionProcessing(deps.signTransaction, false, deps.guardianProvider);
    }

    const result = await waitForTransactionCompletion(txId);
    if ('errorMessage' in result) {
      console.error('[epoch] earn note tx failed', result.errorMessage);
      return { success: false, txId };
    }

    const tx = await Repo.transactions.where({ id: txId }).first();
    const noteId = tx?.outputNoteIds?.[0];
    if (!noteId) {
      console.error('[epoch] earn note tx completed but no outputNoteIds');
      return { success: false, txId };
    }
    console.log('[epoch] earn note created', { noteId, txHash: result.txHash });
    return { success: true, noteId, txId };
  } catch (err) {
    if (!rowCreated) throwIfAborted(signal);
    if (!rowCreated && isAbortError(err)) throw err;
    if (spendingLimitAssessmentFromError(err) !== undefined) throw err;
    if (
      !rowCreated &&
      (isSpendingLimitPriceUnavailable(err) || (err instanceof Error && err.name === 'EarnDepositReviewChangedError'))
    ) {
      throw err;
    }
    console.error('[epoch] createEarnP2IDENote threw', err);
    return { success: false };
  }
}
