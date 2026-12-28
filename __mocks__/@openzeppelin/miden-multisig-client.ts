/**
 * Automatic mock for @openzeppelin/miden-multisig-client.
 *
 * The real package is ESM (type: "module") and pulls in WASM-bound classes
 * that jsdom can't exec. Tests don't exercise the multisig flow — they just
 * need the module to load when guardian/front code is transitively imported.
 */

import type { TransactionRequest } from '@miden-sdk/miden-sdk/lazy';
import { GuardianHttpError } from '@openzeppelin/guardian-client';

export const requestBoundBlockNum = jest.fn((request: TransactionRequest): number | undefined => {
  const authArg = request.authArg();
  if (!authArg) return undefined;
  const preimage = request.adviceMap().get(authArg);
  return preimage?.length === 12 ? Number(preimage[0].asInt()) : undefined;
});

export class BoundBlockNotDeclaredError extends Error {
  readonly code = 'bound_block_not_declared';
  constructor(readonly boundBlockNum: number) {
    super(
      `The transaction request binds block ${boundBlockNum} in its multisig auth args but does ` +
        'not declare it, so it cannot execute at a later chain tip. Build it with ' +
        `feeAwareTransactionRequestBuilder or add withBlockNumbers([${boundBlockNum}])`
    );
    this.name = 'BoundBlockNotDeclaredError';
  }
}

export class ChainBehindBoundBlockError extends Error {
  readonly retryable = true;
  readonly syncHeight: number;
  readonly boundBlockNum: number;
  constructor(details: { syncHeight: number; boundBlockNum: number }) {
    super(
      `the Miden client synced to block ${details.syncHeight}, below block ` +
        `${details.boundBlockNum} the proposal binds; its node has not reached that block yet`
    );
    this.name = 'ChainBehindBoundBlockError';
    this.syncHeight = details.syncHeight;
    this.boundBlockNum = details.boundBlockNum;
  }
}

export class MultisigClient {
  constructor(..._args: unknown[]) {}
  load = jest.fn();
}

export class Multisig {
  accountId = '';
  account = null;
  createP2idProposal = jest.fn();
  createConsumeNotesProposal = jest.fn();
  createProposal = jest.fn();
  createTransactionProposalRequest = jest.fn();
  signProposal = jest.fn();
  executeProposal = jest.fn();
  requestGuardianExecution = jest.fn();
  waitForGuardianExecution = jest.fn();
  pendingExecutionTransactionId = jest.fn(async () => null);
  discardFailedExecution = jest.fn(async () => false);
  discardPendingExecution = jest.fn(async () => false);
  syncState = jest.fn();
  nonce = jest.fn(() => ({ asInt: () => 0n }));
}

export class AccountInspector {
  signerCommitments: string[] = ['0xhot', '0xcold'];
  constructor(..._args: unknown[]) {}
  static fromAccount = jest.fn(() => new AccountInspector());
  // Undefined by default — `getGuardianCommitmentFromAccount` treats a throwing
  // or empty read as "the account names no guardian key", which is the safe
  // reading for a suite that has not set one up.
  static getGuardianPublicKeyCommitment = jest.fn((): string | undefined => undefined);
}

export class GuardianHttpClient {
  constructor(..._args: unknown[]) {}
  setSigner = jest.fn();
  getState = jest.fn();
  getPubkey = jest.fn();
  getStatus = jest.fn();
}

export { GuardianHttpError };

export class GuardianExecutionInDoubtError extends Error {
  readonly proposalId: string;
  readonly pendingTransactionId: string;
  constructor(details: { proposalId: string; pendingTransactionId: string; cause: unknown }) {
    super(
      `GUARDIAN may be executing proposal ${details.proposalId}: the request failed, so transaction ` +
        `${details.pendingTransactionId} stays pending`,
      { cause: details.cause }
    );
    this.name = 'GuardianExecutionInDoubtError';
    this.proposalId = details.proposalId;
    this.pendingTransactionId = details.pendingTransactionId;
  }
}

export class GuardianExecutionRefusedError extends Error {
  readonly code: string;
  readonly userMessage: string;
  readonly retryable: boolean;
  readonly retryAfterSecs: number | null;
  readonly blockingProposalId: string | null;
  constructor(details: {
    code: string;
    message: string;
    retryable: boolean;
    retryAfterSecs: number | null;
    blockingProposalId: string | null;
    cause?: unknown;
  }) {
    super(
      `GUARDIAN refused execution (${details.code}): ${details.message}`,
      details.cause !== undefined ? { cause: details.cause } : undefined
    );
    this.name = 'GuardianExecutionRefusedError';
    this.code = details.code;
    this.userMessage = details.message;
    this.retryable = details.retryable;
    this.retryAfterSecs = details.retryAfterSecs;
    this.blockingProposalId = details.blockingProposalId;
  }
  static fromGuardian(error: unknown): unknown {
    if (!(error instanceof GuardianHttpError) || error.rawCode === null) {
      return error;
    }
    const blocking = error.meta?.blockingProposalId;
    return new GuardianExecutionRefusedError({
      code: error.rawCode,
      message: error.userMessage ?? error.message,
      retryable: error.isRetryable(),
      retryAfterSecs: error.retryAfterSecs() ?? null,
      blockingProposalId: typeof blocking === 'string' ? blocking : null,
      cause: error
    });
  }
}

export const localExecutionReason = (proposal: { metadata?: { proposalType?: string } }): string | null =>
  proposal?.metadata?.proposalType === 'switch_guardian' ? 'switch_guardian' : null;

export const describeLocalExecutionReason = (reason: string): string =>
  reason === 'switch_guardian'
    ? 'switching Guardian verifies the new endpoint, registers the account there, and repoints this client'
    : reason;

export class FalconSigner {
  constructor(..._args: unknown[]) {}
}

export class EcdsaSigner {
  // The guardian auto-detection probe reads `commitment` and authenticates the
  // lookup with `signLookupMessage`; both are cheap stubs here.
  readonly commitment = 'ecdsa-commitment';
  readonly publicKey = 'ecdsa-public-key';
  constructor(..._args: unknown[]) {}
  signLookupMessage = jest.fn(async () => 'ecdsa-lookup-signature');
  signCommitment = jest.fn(async () => 'ecdsa-signature');
}

export class ParaSigner {
  constructor(..._args: unknown[]) {}
}

export class MidenWalletSigner {
  constructor(..._args: unknown[]) {}
}

export const createMultisigAccount = jest.fn();
export const validateMultisigConfig = jest.fn();
export const buildMultisigStorageSlots = jest.fn();
export const buildGuardianStorageSlots = jest.fn();
export const storageLayoutBuilder = jest.fn();

// Update-signers + summary builders used by createReplaceHotKeyProposal. The
// real implementations touch WASM; tests mock-or-spy as needed.
export const buildUpdateSignersTransactionRequest = jest.fn(async () => ({
  request: { kind: 'update-signers-request' },
  salt: { toHex: () => 'salt-hex' }
}));
// Tip summary used by createReplaceHotKeyProposal and the direct switch.
export const executeForSummaryAtTip = jest.fn(async () => ({
  serialize: () => new Uint8Array([0xab]),
  toCommitment: () => ({ toHex: () => '0xsummary-commitment' })
}));

// Update-guardian builder used by the direct-switch fallback.
export const buildUpdateGuardianTransactionRequest = jest.fn(async () => ({
  request: { kind: 'update-guardian-request', serialize: () => new Uint8Array([0xcd]) },
  salt: { toHex: () => 'salt-hex' }
}));

// The package's real heuristic, copied from its `connectivity.ts` — the
// direct-switch fallback's unreachable-vs-semantic routing depends on it behaving
// faithfully (an "unreachable" verdict converts a coordinated guardian switch
// into a unilateral on-chain rotation), so this is NOT a jest.fn stub.
//
// It has to be a copy rather than a delegation: `moduleNameMapper` points this
// specifier at this file, so `jest.requireActual` on it resolves back here, and
// the package ships ESM that `transformIgnorePatterns` excludes from transform,
// so reaching its file path directly does not work either.
//
// The copy is pinned instead — `direct-switch.test.ts` derives the token list
// from the shipped `connectivity.js` and holds the two sets EQUAL, so a
// package-side change fails a test rather than silently leaving every
// classification test asserting semantics that no longer exist. Equality, not
// containment, because the two directions fail differently and the second is
// the dangerous one: a token the package ADDS and this copy lacks makes the
// mock under-match, while a token the package REMOVES leaves it over-matching —
// still calling an error a transport failure after the shipped heuristic has
// decided it is a semantic guardian rejection, which is the verdict that turns
// a coordinated guardian switch into a unilateral on-chain rotation.
export const isLikelyNetworkError = (err: unknown): boolean => {
  const message = (err as { message?: string } | null | undefined)?.message ?? String(err ?? '');
  const lower = message.toLowerCase();
  if (lower.includes('failed to fetch')) return true;
  if (lower.includes('networkerror')) return true;
  if (lower.includes('network error')) return true;
  if (lower.includes('load failed')) return true;
  if (lower.includes('abort')) return true;
  if (lower.includes('timeout') || lower.includes('timed out')) return true;
  if (lower.includes('connection')) return true;
  if (lower.includes('econnrefused') || lower.includes('enotfound')) return true;
  if (lower.includes('dns')) return true;
  return false;
};

export class StorageLayoutBuilder {
  constructor(..._args: unknown[]) {}
}
