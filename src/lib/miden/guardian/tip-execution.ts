import type { MidenClient, OutputNote, TransactionRequest } from '@miden-sdk/miden-sdk/lazy';
import {
  BoundBlockNotDeclaredError,
  ChainBehindBoundBlockError,
  requestBoundBlockNum
} from '@openzeppelin/miden-multisig-client';

import { splitExecutedOutputNotes } from 'lib/miden/activity/fee-notes';
import { syncAndRecordFeeFaucet } from 'lib/miden/sdk/sync-and-record-fee-faucet';
import { isWasmTrap, readWasmHandle } from 'lib/miden/sdk/wasm-handle';

/**
 * Multisig replay-protection slot written on every Guardian transaction, including empty reclaims.
 * Duplicated from `@openzeppelin/miden-multisig-client` `layout.d.ts` because its package exports only `"."`.
 */
const MULTISIG_EXECUTED_TRANSACTIONS_SLOT = 'miden::standards::auth::multisig::executed_transactions';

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
 * A request built with `ignoreInvalidInputNotes()` dropped every input note at execution time and carries no
 * other request intent or executed non-fee effect, so proposing, proving, or submitting it would pay a fee
 * for a no-op transaction.
 */
export class EmptyIgnoredInputNotesError extends Error {
  readonly errorBeforeSubmit = true;

  constructor() {
    super('No valid input notes remain to consume; all input notes were already spent or invalid');
    this.name = 'EmptyIgnoredInputNotesError';
  }
}

type FreeableHandle = { free?: () => void };

type StorageSlotWithName = FreeableHandle & {
  readonly slotName: string;
};

type StoragePatchLike = FreeableHandle & {
  isEmpty?: () => boolean;
  valueSlots?: () => ReadonlyArray<StorageSlotWithName>;
  mapSlots?: () => ReadonlyArray<StorageSlotWithName>;
};

type AccountStateChangeLike = FreeableHandle & {
  storage(): StoragePatchLike;
};

type IgnoredInputNotesRequest = {
  ignoresInvalidInputNotes?: () => boolean;
  expectedOutputOwnNotes?: () => ReadonlyArray<FreeableHandle>;
  expectedFutureNotes?: () => ReadonlyArray<FreeableHandle>;
  accountCodeUpgrade?: () => FreeableHandle | undefined;
  scriptArg?: () => FreeableHandle | undefined;
};

type ExecutedWithInputNotes = FreeableHandle & {
  inputNotes(): FreeableHandle & { isEmpty(): boolean };
  userOutputNotes?: () => ReadonlyArray<FreeableHandle>;
  outputNotes?: () => { notes: () => OutputNote[] };
  blockHeader?: () => { verificationBaseFee: () => number };
  accountPatch?: () => AccountStateChangeLike;
  accountDelta?: () => AccountStateChangeLike;
};

const freeAll = (handles: ReadonlyArray<FreeableHandle>): void => {
  let firstError: unknown;
  let hasError = false;
  for (const handle of handles) {
    try {
      handle.free?.();
    } catch (error) {
      if (isWasmTrap(error)) throw error;
      if (!hasError) {
        firstError = error;
        hasError = true;
      }
    }
  }
  if (hasError) throw firstError;
};

const hasAnyHandle = (handles: ReadonlyArray<FreeableHandle>): boolean => {
  const nonEmpty = handles.length > 0;
  freeAll(handles);
  return nonEmpty;
};

const hasDefinedHandle = (handle: FreeableHandle | undefined): boolean => {
  if (handle === undefined) return false;
  return readWasmHandle(handle, () => true);
};

const hasRequestIntent = (request: IgnoredInputNotesRequest): boolean => {
  if (typeof request.expectedOutputOwnNotes === 'function' && hasAnyHandle(request.expectedOutputOwnNotes())) {
    return true;
  }
  if (typeof request.expectedFutureNotes === 'function' && hasAnyHandle(request.expectedFutureNotes())) {
    return true;
  }
  if (typeof request.accountCodeUpgrade === 'function' && hasDefinedHandle(request.accountCodeUpgrade())) {
    return true;
  }
  if (typeof request.scriptArg === 'function' && hasDefinedHandle(request.scriptArg())) {
    return true;
  }
  return false;
};

const hasNonFeeOutputNotes = (executed: ExecutedWithInputNotes): boolean => {
  if (typeof executed.userOutputNotes === 'function') {
    return hasAnyHandle(executed.userOutputNotes());
  }
  if (typeof executed.outputNotes === 'function') {
    const { feeNote, userNotes } = splitExecutedOutputNotes({
      outputNotes: executed.outputNotes.bind(executed),
      blockHeader: executed.blockHeader?.bind(executed)
    });
    const hasNotes = userNotes.length > 0;
    freeAll(feeNote ? [...userNotes, feeNote] : userNotes);
    return hasNotes;
  }
  return false;
};

const hasNonAuthSlot = (slots: ReadonlyArray<StorageSlotWithName>): boolean => {
  let changed = false;
  try {
    changed = slots.some(slot => slot.slotName !== MULTISIG_EXECUTED_TRANSACTIONS_SLOT);
  } catch (error) {
    if (!isWasmTrap(error)) freeAll(slots);
    throw error;
  }
  freeAll(slots);
  return changed;
};

const hasNonAuthStorageChange = (storage: StoragePatchLike): boolean => {
  if (typeof storage.isEmpty === 'function' && storage.isEmpty()) return false;
  if (typeof storage.valueSlots === 'function' && hasNonAuthSlot(storage.valueSlots())) return true;
  if (typeof storage.mapSlots === 'function' && hasNonAuthSlot(storage.mapSlots())) return true;
  return false;
};

const hasExecutedStorageEffect = (executed: ExecutedWithInputNotes): boolean => {
  const change =
    typeof executed.accountPatch === 'function'
      ? executed.accountPatch()
      : typeof executed.accountDelta === 'function'
        ? executed.accountDelta()
        : undefined;
  if (change === undefined) return false;
  return readWasmHandle(change, stateChange => readWasmHandle(stateChange.storage(), hasNonAuthStorageChange));
};

export const assertIgnoredInputNotesConsumed = (
  request: IgnoredInputNotesRequest,
  readExecuted: () => ExecutedWithInputNotes,
  { ownsExecuted = true }: { ownsExecuted?: boolean } = {}
): void => {
  if (request.ignoresInvalidInputNotes?.() !== true) return;
  const check = (executed: ExecutedWithInputNotes) => {
    if (!readWasmHandle(executed.inputNotes(), notes => notes.isEmpty())) return;
    if (hasRequestIntent(request)) return;
    if (hasNonFeeOutputNotes(executed)) return;
    if (hasExecutedStorageEffect(executed)) return;
    throw new EmptyIgnoredInputNotesError();
  };
  if (ownsExecuted) readWasmHandle(readExecuted(), check);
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
