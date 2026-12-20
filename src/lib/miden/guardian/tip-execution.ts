import type { MidenClient, TransactionRequest } from '@miden-sdk/miden-sdk/lazy';
import {
  BoundBlockNotDeclaredError,
  ChainBehindBoundBlockError,
  requestBoundBlockNum
} from '@openzeppelin/miden-multisig-client';

import { syncAndRecordFeeFaucet } from 'lib/miden/sdk/sync-and-record-fee-faucet';
import { readWasmHandle } from 'lib/miden/sdk/wasm-handle';

/**
 * A hand-built proposal request with no multisig auth args binds no block, and the Guardian
 * refuses a proposal without one only after it was pushed.
 */
export class UnboundGuardianRequestError extends Error {
  constructor(accountId: string, requestKind: string) {
    super(`Guardian account ${accountId}: the ${requestKind} request carries no multisig auth args`);
    this.name = 'UnboundGuardianRequestError';
  }
}

/**
 * A request built with `ignoreInvalidInputNotes()` dropped every input note at execution time and creates no own
 * output notes, so proposing, proving, or submitting it would pay a fee for a no-op transaction.
 */
export class EmptyIgnoredInputNotesError extends Error {
  constructor() {
    super('No valid input notes remain to consume; all input notes were already spent or invalid');
    this.name = 'EmptyIgnoredInputNotesError';
  }
}

type ExecutedWithInputNotes = {
  inputNotes(): { isEmpty(): boolean; free?: () => void };
};

export const assertIgnoredInputNotesConsumed = (
  request: Partial<Pick<TransactionRequest, 'ignoresInvalidInputNotes' | 'expectedOutputOwnNotes'>>,
  readExecuted: () => ExecutedWithInputNotes,
  { ownsExecuted = false }: { ownsExecuted?: boolean } = {}
): void => {
  if (request.ignoresInvalidInputNotes?.() !== true) return;
  const check = (executed: ExecutedWithInputNotes) => {
    if (!readWasmHandle(executed.inputNotes(), notes => notes.isEmpty())) return;
    if (typeof request.expectedOutputOwnNotes === 'function') {
      const ownNotes = request.expectedOutputOwnNotes();
      const hasOwnOutputNotes = ownNotes.length > 0;
      for (const note of ownNotes) note.free?.();
      if (hasOwnOutputNotes) return;
    }
    throw new EmptyIgnoredInputNotesError();
  };
  if (ownsExecuted) readWasmHandle(readExecuted() as ExecutedWithInputNotes & { free?: () => void }, check);
  else check(readExecuted());
};

/** The block a hand-built proposal request binds; read before its summary executes. */
export const requireRequestBoundBlockNum = (
  request: TransactionRequest,
  accountId: string,
  requestKind: string
): number => {
  const boundBlockNum = requestBoundBlockNum(request);
  if (boundBlockNum === undefined) throw new UnboundGuardianRequestError(accountId, requestKind);
  return boundBlockNum;
};

export const prepareGuardianTipExecution = async (
  client: Pick<MidenClient, 'syncChain' | 'getSyncHeight' | 'feeFaucetId'>,
  request: TransactionRequest,
  assertLive: () => void
): Promise<void> => {
  const boundBlockNum = requestBoundBlockNum(request);
  if (boundBlockNum !== undefined && !request.blockNumbers().includes(boundBlockNum)) {
    throw new BoundBlockNotDeclaredError(boundBlockNum);
  }

  // Foreign accounts load at the store's tip, which may itself have been pruned.
  await syncAndRecordFeeFaucet(client, () => client.syncChain(), assertLive);
  assertLive();
  if (boundBlockNum !== undefined) {
    const syncHeight = await client.getSyncHeight();
    assertLive();
    if (syncHeight < boundBlockNum) {
      throw new ChainBehindBoundBlockError({ syncHeight, boundBlockNum });
    }
  }
};
