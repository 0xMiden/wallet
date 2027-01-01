import { getMessage } from 'lib/i18n/core';
import { OffscreenAbortFacts, OffscreenDeadlineTimer, OperationAbortedError } from 'lib/miden/back/offscreen-codec';
import { ProposalChainSyncError } from 'lib/miden/guardian';
import { GUARDIAN_REQUEST_TIMEOUT_MS, GuardianRequestTimeoutError } from 'lib/miden/guardian/native-http';
import { markFailedReexecution, ProofFreshnessUnknownError, StaleProofError } from 'lib/miden/guardian/proof-freshness';
import { IgnoredInputNotesFeeUnknownError } from 'lib/miden/guardian/tip-execution';
import { ApplyAfterSubmitError, SubmitCrossingUnrecordedError } from 'lib/miden/sdk/sdk-error-code';
import { WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import { ONE_CLICK_EXPIRED_ERROR, OneClickDeadlineError } from 'lib/one-click/deadline';
import { snapshotProposalEffectRefusal } from 'lib/telemetry/crash-diagnostics';
import { annotateOffscreenDeadline } from 'lib/telemetry/offscreen-deadline-diagnostics';

import {
  chunkAutoConsumeBatch,
  CLAIM_VAULT_SHORTFALL_ERROR,
  deterministicKernelFailureCopy,
  ERR_FEE_CONVERSION_INFO_COMMITMENT_MISMATCH_CODE,
  formatRawTransactionError,
  GUARDIAN_UNREACHABLE_ERROR,
  guardianHoldRetryMessage,
  INVALID_NOTE_ERROR,
  isExecutionFailureMessage,
  isFeeConversionCommitmentMismatchError,
  isGuardianOutage,
  isNodeOutage,
  isOutcomeUnconfirmed,
  isProverProcedureMismatch,
  isUnconfirmedFailure,
  isVaultShortfallError,
  isVaultShortfallRow,
  resolveTransactionErrorMessage,
  ROTATION_FUNDING_NON_NATIVE_ERROR,
  ROTATION_FUNDING_NOTE_UNAVAILABLE_ERROR,
  ROTATION_PENDING_CONSUME_ERROR,
  RotationGateConsumeRefusal,
  STALE_PROOF_ERROR,
  SUBMIT_CROSSING_UNRECORDED_ERROR,
  TRANSACTION_FEE_COMMITMENT_MISMATCH_ERROR,
  TRANSACTION_FEE_CONVERSION_INFO_MISSING_ERROR,
  TRANSACTION_FORCE_CANCELLED_ERROR,
  TRANSACTION_INTERRUPTED_ERROR,
  TRANSACTION_INTERRUPTED_ON_STARTUP,
  TRANSACTION_VAULT_SHORTFALL_ERROR,
  PROVER_PROCEDURE_MISMATCH_ERROR,
  ProposalEffectRefusedError,
  ProposalFeeUnknownError,
  PROOF_FRESHNESS_UNKNOWN_ERROR,
  REMOTE_PROVER_FAILED_ERROR,
  LOCAL_PROVER_FAILED_ERROR,
  TRANSACTION_ENGINE_RECOVERED_ERROR,
  TRANSACTION_ENGINE_RECOVERED_PRE_WRITE_ERROR,
  TRANSACTION_EXPIRED_ERROR,
  TRANSACTION_STUCK_ERROR,
  USER_CANCELLED_TRANSACTION_REASON
} from './constants';
import { ISubmitEvidence, ITransaction, ITransactionStatus } from '../db/types';

describe('chunkAutoConsumeBatch', () => {
  const notes = (count: number, amount: string) =>
    Array.from({ length: count }, (_unused, index) => ({ id: `n${String(index).padStart(2, '0')}`, amount }));

  it('keeps a batch of up to eight notes whole, whatever it is worth, since the caller measured it', () => {
    expect(chunkAutoConsumeBatch(notes(8, '1'), 10000).map(chunk => chunk.length)).toEqual([8]);
  });

  it('splits a larger batch into chunks of eight in id order and leaves out a chunk not worth its own fee', () => {
    // 20 notes of 5 fees: two chunks of 8 are worth 40 fees each, the 4 left over only the floor.
    const chunks = chunkAutoConsumeBatch([...notes(20, '50000')].reverse(), 10000);
    expect(chunks.map(chunk => chunk.map(note => note.id))).toEqual([
      notes(8, '50000').map(note => note.id),
      notes(16, '50000')
        .slice(8)
        .map(note => note.id)
    ]);
  });

  it('keeps every chunk on a chain that charges no fee', () => {
    expect(chunkAutoConsumeBatch(notes(20, '1'), 0).map(chunk => chunk.length)).toEqual([8, 8, 4]);
  });

  it('refuses every chunk of a split claim while the fee is unknown', () => {
    expect(chunkAutoConsumeBatch(notes(9, '1000000000'), null)).toEqual([]);
  });

  it('refuses one chunk of eight notes while the fee is unknown', () => {
    expect(chunkAutoConsumeBatch(notes(8, '1000000000'), null)).toEqual([]);
  });
});

// The real native-prover error captured in #487.
const MISSING_PROCEDURE =
  'MidenNativeProver: prover rejected the transaction: failed to execute transaction kernel program: ' +
  'procedure with root digest 0x8bf4fec02765083b9280422f01a814de8f2a53564797969fac2f608197727b22 could not be found';

describe('isProverProcedureMismatch', () => {
  it('matches the native-prover missing-procedure signature', () => {
    expect(isProverProcedureMismatch(new Error(MISSING_PROCEDURE))).toBe(true);
  });

  it('matches regardless of order/casing of the two markers', () => {
    expect(isProverProcedureMismatch('Could Not Be Found ... procedure with root digest 0xabc')).toBe(true);
  });

  it('does not match a transient prover timeout', () => {
    expect(isProverProcedureMismatch(new Error('request timeout while proving'))).toBe(false);
  });

  it('does not match an unrelated failure', () => {
    expect(isProverProcedureMismatch(new Error('insufficient balance'))).toBe(false);
  });
});

describe('resolveTransactionErrorMessage', () => {
  it('surfaces the real cause for a native-prover procedure mismatch instead of a remote-timeout relabel (#487)', () => {
    // On the delegated proving stage a generic failure is rewritten to
    // REMOTE_PROVER_FAILED_ERROR ("please try again"); a deterministic procedure
    // mismatch must keep its own message instead of that misleading copy.
    expect(resolveTransactionErrorMessage(new Error(MISSING_PROCEDURE), 'proving', true)).toBe(
      PROVER_PROCEDURE_MISMATCH_ERROR
    );
    expect(resolveTransactionErrorMessage(new Error(MISSING_PROCEDURE), 'proving', true)).not.toBe(
      REMOTE_PROVER_FAILED_ERROR
    );
    // Same when local/native proving ran (non-delegated), under the broad
    // 'sending' stage.
    expect(resolveTransactionErrorMessage(new Error(MISSING_PROCEDURE), 'sending', false)).toBe(
      PROVER_PROCEDURE_MISMATCH_ERROR
    );
  });

  it('refuses to promise "no funds moved" for a lock-recovery eviction at the proving stage (#775)', () => {
    // The stage-based copy is only honest for an error that STOPPED the
    // pipeline. An eviction abandons one that keeps running and can still
    // submit, so the reassuring version would be a promise the wallet cannot
    // keep — and it invites the retry that pays twice.
    const poisoned = new WasmClientPoisonedError('watchdog');
    expect(resolveTransactionErrorMessage(poisoned, 'proving', true)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
    expect(resolveTransactionErrorMessage(poisoned, 'proving', true)).not.toBe(REMOTE_PROVER_FAILED_ERROR);
    // Local prover, and the broad non-guardian 'sending' stage, take the same
    // hedged copy rather than "please try again".
    expect(resolveTransactionErrorMessage(poisoned, 'proving', false)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
    expect(resolveTransactionErrorMessage(poisoned, 'sending', true)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
    expect(resolveTransactionErrorMessage(poisoned, undefined, undefined)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
  });

  it('drops the hedge when the caller proved the abandonment landed BEFORE any write (#777)', () => {
    // The hedge is honest only where a submit is possible. `cancel.ts` can prove it is
    // not — a row still at a pre-write stage with no `processingStartedAt` was never
    // picked up — and there the hedge is a falsehood that costs something real: it tells
    // the user to go check their activity and wait, on a row whose Retry is safe. The
    // extension reaches this on a routine non-critical `deadline-no-kill`.
    for (const error of [
      new WasmClientPoisonedError('watchdog'),
      new OperationAbortedError('op-1', 'deadline'),
      new Error('WebClient terminated')
    ]) {
      expect(resolveTransactionErrorMessage(error, 'syncing', false, true)).toBe(
        TRANSACTION_ENGINE_RECOVERED_PRE_WRITE_ERROR
      );
      // Absent or false, the hedge stands: the flag is opt-in, so no existing caller
      // silently starts promising "nothing was submitted".
      expect(resolveTransactionErrorMessage(error, 'syncing', false, false)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
      expect(resolveTransactionErrorMessage(error, 'syncing', false)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
    }
    // And it never leaks onto an unrelated error, whose stage copy is already accurate.
    expect(resolveTransactionErrorMessage(new Error(MISSING_PROCEDURE), 'proving', false, true)).toBe(
      PROVER_PROCEDURE_MISMATCH_ERROR
    );
  });

  it('hedges the same way for an offscreen DEADLINE kill, not just a watchdog eviction (#777)', () => {
    // The other half of the same equivalence class. `cancel.ts` stamps
    // `mayHaveSubmitted` for an abort exactly as it does for a poison, so the
    // reassuring copy put "No funds moved — please try again" on the very row whose
    // Retry then refuses with "may already have been submitted": two contradictory
    // statements about the same money, from one error.
    const aborted = new OperationAbortedError('op-1', 'offscreen deadline');
    expect(resolveTransactionErrorMessage(aborted, 'proving', true)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
    expect(resolveTransactionErrorMessage(aborted, 'proving', true)).not.toBe(REMOTE_PROVER_FAILED_ERROR);
    expect(resolveTransactionErrorMessage(aborted, 'proving', false)).not.toBe(LOCAL_PROVER_FAILED_ERROR);
    expect(resolveTransactionErrorMessage(aborted, 'sending', true)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
  });

  it('hedges the same way for a terminated client, and leaves the landed shape to its own copy', () => {
    for (const message of ['Client terminated', 'WebClient terminated']) {
      const wrapped = new Error('send failed', { cause: new Error(message) });
      expect(resolveTransactionErrorMessage(wrapped, 'proving', true)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
      expect(resolveTransactionErrorMessage(wrapped, 'sending', false)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
    }
    const landed = new ApplyAfterSubmitError(new Error('Client terminated'));
    expect(resolveTransactionErrorMessage(landed, 'sending', true)).not.toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
  });

  it('hedges the same way for a kill wrapped in another error (#1313)', () => {
    const wrapped = new Error('could not create the proposal', {
      cause: new OperationAbortedError('op-1', 'deadline')
    });
    expect(resolveTransactionErrorMessage(wrapped, 'creating-proposal')).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
    expect(resolveTransactionErrorMessage(wrapped, 'syncing', false, true)).toBe(
      TRANSACTION_ENGINE_RECOVERED_PRE_WRITE_ERROR
    );
  });

  it('names a failed crossing write as nothing sent, never as a prover failure, at any depth (#1081)', () => {
    const crossing = new SubmitCrossingUnrecordedError('tx-1', new Error('QuotaExceededError'));
    const wrapped = new Error('the send failed', { cause: crossing });
    for (const error of [crossing, wrapped]) {
      for (const delegateTransaction of [true, false]) {
        expect(resolveTransactionErrorMessage(error, 'proving', delegateTransaction)).toBe(
          SUBMIT_CROSSING_UNRECORDED_ERROR
        );
      }
    }
  });

  it('still maps a generic delegated proving failure to the remote-prover message', () => {
    expect(resolveTransactionErrorMessage(new Error('prover exploded'), 'proving', true)).toBe(
      REMOTE_PROVER_FAILED_ERROR
    );
  });

  it('still maps a generic local proving failure to the local-prover message', () => {
    expect(resolveTransactionErrorMessage(new Error('prover exploded'), 'proving', false)).toBe(
      LOCAL_PROVER_FAILED_ERROR
    );
  });

  it('passes through an unrelated failure raw', () => {
    expect(resolveTransactionErrorMessage(new Error('insufficient balance'), 'sending')).toBe(
      'Error: insufficient balance'
    );
  });

  it('names an unreachable guardian before submit in plain language (#779)', () => {
    // Hedged between the guardian and the network, since the proposal stages also call the node.
    expect(resolveTransactionErrorMessage(new TypeError('Failed to fetch'), 'creating-proposal')).toBe(
      'The guardian or the Miden network could not be reached, so this transaction was not sent. Your funds are ' +
        'safe; try again in a moment.'
    );
    expect(
      resolveTransactionErrorMessage(Object.assign(new Error('Bad Gateway'), { status: 502 }), 'signing-proposal')
    ).toBe(GUARDIAN_UNREACHABLE_ERROR);
  });

  it('leaves an unreachable-looking failure at any other stage raw (#779)', () => {
    expect(resolveTransactionErrorMessage(new TypeError('Failed to fetch'), 'sending')).toBe(
      'TypeError: Failed to fetch'
    );
  });

  it('names a fee or vault failure a guardian 5xx carries rather than calling it unreachable (#779)', () => {
    // A 5xx reads as unreachable, but the kernel's own code in its text is the more specific reading.
    const feeCode = Object.assign(new Error('assertion failed with error code: 14712559985122731094'), {
      status: 500
    });
    expect(resolveTransactionErrorMessage(feeCode, 'creating-proposal')).toBe(
      TRANSACTION_FEE_CONVERSION_INFO_MISSING_ERROR
    );
    const shortfall = Object.assign(
      new Error('the amount of the asset in the vault is less than the amount to remove'),
      { status: 502 }
    );
    expect(resolveTransactionErrorMessage(shortfall, 'signing-proposal')).toBe(TRANSACTION_VAULT_SHORTFALL_ERROR);
  });

  it.each(['creating-proposal', 'signing-proposal'] as const)(
    'passes the reaper reasons through unchanged at %s, where every requeued row is reaped (#779)',
    stage => {
      // The reapers write these as bare strings; a copy edit adding "timed out" or "connection" would otherwise
      // relabel every reaped row as a guardian outage.
      expect(resolveTransactionErrorMessage(TRANSACTION_EXPIRED_ERROR, stage)).toBe(TRANSACTION_EXPIRED_ERROR);
      expect(resolveTransactionErrorMessage(TRANSACTION_STUCK_ERROR, stage)).toBe(TRANSACTION_STUCK_ERROR);
    }
  );
});
describe('fee failures', () => {
  const vaultShortfall = new Error(
    'failed to execute transaction kernel program: failed to remove the fungible asset from ' +
      'the vault since the amount of the asset in the vault is less than the amount to remove'
  );

  it('does not attribute the generic vault-shortfall assertion to the fee', () => {
    // The kernel assertion says a vault held less of SOME asset than the transaction
    // tried to remove -- it does not say which. The fee is one producer; an ordinary
    // send against a stale local balance is another, and `resolveHeldFungibleAsset`
    // documents two more. Attributing all of them to the fee told users holding plenty
    // of MIDEN to "Receive some MIDEN", and called a stale-state failure deterministic
    // -- talking them out of the resync that actually fixes it.
    const message = resolveTransactionErrorMessage(vaultShortfall);
    expect(message).toBe(TRANSACTION_VAULT_SHORTFALL_ERROR);
    expect(message).not.toBe(TRANSACTION_FEE_CONVERSION_INFO_MISSING_ERROR);
  });

  it('still replaces that raw assertion with something a user can act on', () => {
    // Not attributing it is not the same as passing the kernel text through: raw, it
    // reads as an internal error. The replacement names both candidates and points at
    // the resync, without claiming which asset fell short.
    const message = resolveTransactionErrorMessage(vaultShortfall);
    expect(message).not.toContain('transaction kernel program');
    expect(message).toContain('network fee');
  });

  it('names a missing fee conversion info abort rather than its numeric error code', () => {
    // ERR_FEE_CONVERSION_INFO_MISSING surfaces only as a hashed code, which tells
    // the user nothing and tells support even less.
    const err = new Error('assertion failed with error code: 14712559985122731094');
    expect(resolveTransactionErrorMessage(err)).toBe(TRANSACTION_FEE_CONVERSION_INFO_MISSING_ERROR);
  });

  it('does not blame the balance for a missing conversion-info commitment', () => {
    // The code says "requires conversion info", not "insufficient funds". The old
    // copy read "Not enough MIDEN to pay the network fee. Receive some MIDEN and
    // try again", which on a Guardian custom proposal sent the user to top up an
    // account that was already funded — the one action that provably cannot help.
    const err = new Error('assertion failed with error code: 14712559985122731094');
    const message = resolveTransactionErrorMessage(err);
    expect(message).not.toMatch(/receive some miden/i);
    expect(message).not.toMatch(/not enough/i);
  });
});

describe('a dApp request whose own fee commitment does not verify (#1475)', () => {
  // What the extension stored for #1475: the offscreen wrapper, the SDK chain and the kernel's ANSI marks.
  const reported = new Error(
    "Offscreen call 'newTransaction' failed: failed to execute transaction: transaction execution failed: " +
      'failed to execute transaction kernel program: \x1b[31mx\x1b[0m assertion failed with error code: ' +
      '15404814807981965102'
  );

  it('names the dApp request instead of the hashed kernel code', () => {
    expect(resolveTransactionErrorMessage(reported, 'sending')).toBe(TRANSACTION_FEE_COMMITMENT_MISMATCH_ERROR);
  });

  it('is the code of the masm message', () => {
    expect(ERR_FEE_CONVERSION_INFO_COMMITMENT_MISMATCH_CODE).toBe('15404814807981965102');
    expect(isFeeConversionCommitmentMismatchError('assertion failed with error code: 15404814807981965102')).toBe(true);
  });

  it('does not read a longer number that contains the code', () => {
    expect(isFeeConversionCommitmentMismatchError('error code: 115404814807981965102')).toBe(false);
    expect(isFeeConversionCommitmentMismatchError('error code: 154048148079819651021')).toBe(false);
  });

  it('says a retry fails the same way and does not blame the balance', () => {
    expect(TRANSACTION_FEE_COMMITMENT_MISMATCH_ERROR).toMatch(/dApp/);
    expect(TRANSACTION_FEE_COMMITMENT_MISMATCH_ERROR).toMatch(/nothing was submitted/);
    expect(TRANSACTION_FEE_COMMITMENT_MISMATCH_ERROR).toMatch(/fail the same way/);
    expect(TRANSACTION_FEE_COMMITMENT_MISMATCH_ERROR).not.toMatch(/balance|receive some/i);
  });

  it('leaves the missing-info code its own copy', () => {
    const missing = new Error('assertion failed with error code: 14712559985122731094');
    expect(resolveTransactionErrorMessage(missing)).toBe(TRANSACTION_FEE_CONVERSION_INFO_MISSING_ERROR);
  });
});

// The dApp consent sheet reads a failed dry run through this helper, so it must give exactly the Failed row's copy.
describe('deterministicKernelFailureCopy', () => {
  it.each([
    ['14712559985122731094', TRANSACTION_FEE_CONVERSION_INFO_MISSING_ERROR],
    ['15404814807981965102', TRANSACTION_FEE_COMMITMENT_MISMATCH_ERROR],
    ['644413868907058392', TRANSACTION_VAULT_SHORTFALL_ERROR]
  ])('agrees with the classifier for code %s', (code, copy) => {
    const raw = `failed to execute transaction kernel program: assertion failed with error code: ${code}`;
    expect(deterministicKernelFailureCopy(raw)).toBe(copy);
    expect(resolveTransactionErrorMessage(new Error(raw), 'sending')).toBe(copy);
  });

  it('names nothing for text without a code the classifier names', () => {
    expect(deterministicKernelFailureCopy('assertion failed with error code: 9876543210')).toBeUndefined();
    expect(deterministicKernelFailureCopy('note not found')).toBeUndefined();
  });
});

describe('the vault shortfall by its kernel code (#805)', () => {
  // What an unfunded account's rotation failed with on a fee-charging chain: the code, no text.
  const codeOnly = 'assertion failed with error code: 644413868907058392';

  it('maps the code-only kernel line to the vault-shortfall copy', () => {
    expect(isVaultShortfallError(codeOnly)).toBe(true);
    expect(resolveTransactionErrorMessage(new Error(codeOnly))).toBe(TRANSACTION_VAULT_SHORTFALL_ERROR);
  });

  it('reads the code-only line in a guardian 5xx as the shortfall, not an outage to retry (#779)', () => {
    const in5xx = Object.assign(new Error(codeOnly), { status: 500 });
    expect(isGuardianOutage(in5xx)).toBe(false);
    expect(resolveTransactionErrorMessage(in5xx, 'creating-proposal')).toBe(TRANSACTION_VAULT_SHORTFALL_ERROR);
  });

  it('keeps the conversion-info reading when a line carries both codes', () => {
    const both = new Error('assertion failed with error code: 14712559985122731094, then 644413868907058392');
    expect(resolveTransactionErrorMessage(both)).toBe(TRANSACTION_FEE_CONVERSION_INFO_MISSING_ERROR);
  });

  it('does not read another kernel code as a shortfall', () => {
    expect(isVaultShortfallError('assertion failed with error code: 9876543210')).toBe(false);
  });

  it('matches the identity name and wording beyond the telemetry slice limit', () => {
    expect(isVaultShortfallError('ERR_VAULT_FUNGIBLE_ASSET_AMOUNT_LESS_THAN_AMOUNT_TO_WITHDRAW')).toBe(true);
    expect(isVaultShortfallError('x'.repeat(5000) + '644413868907058392')).toBe(true);
  });
});

describe('isRequestNoteConsumedError in guardian 5xx responses', () => {
  it('treats a guardian 5xx carrying request_note_consumed as terminal rather than an outage', () => {
    const consumedMessage =
      'failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed';
    const in5xx = Object.assign(new Error(consumedMessage), { status: 500 });
    expect(isGuardianOutage(in5xx)).toBe(false);
    expect(resolveTransactionErrorMessage(in5xx, 'creating-proposal')).toContain('has already been consumed');
  });
});

describe('isVaultShortfallRow', () => {
  type RowShape = Pick<ITransaction, 'type' | 'status' | 'error' | 'rawError'>;
  const failedRotation: RowShape = { type: 'replace-hot-key', status: ITransactionStatus.Failed };

  it('is true for a failed rotation classified as a vault shortfall', () => {
    expect(isVaultShortfallRow({ ...failedRotation, error: TRANSACTION_VAULT_SHORTFALL_ERROR })).toBe(true);
  });

  it('is true for a failed rotation an older build left with the raw code-only line', () => {
    expect(
      isVaultShortfallRow({ ...failedRotation, error: 'assertion failed with error code: 644413868907058392' })
    ).toBe(true);
  });

  it('reads the raw error when the display message was rewritten', () => {
    const row: RowShape = {
      ...failedRotation,
      error: 'Something else',
      rawError: 'Error: assertion failed with error code: 644413868907058392'
    };
    expect(isVaultShortfallRow(row)).toBe(true);
  });

  it('is false for a rotation that failed for another reason', () => {
    expect(isVaultShortfallRow({ ...failedRotation, error: 'guardian unreachable' })).toBe(false);
    expect(isVaultShortfallRow(failedRotation)).toBe(false);
  });

  it('is false for other types and for a rotation that has not failed', () => {
    expect(isVaultShortfallRow({ ...failedRotation, type: 'consume', error: TRANSACTION_VAULT_SHORTFALL_ERROR })).toBe(
      false
    );
    expect(
      isVaultShortfallRow({
        ...failedRotation,
        status: ITransactionStatus.Queued,
        error: TRANSACTION_VAULT_SHORTFALL_ERROR
      })
    ).toBe(false);
  });
});

// The one predicate the rotation gate (HotKeyRotationGate.selectors) and Activity History both
// read a failed row through (#1250), so the two never disagree on which rows are unconfirmed.
describe('isUnconfirmedFailure', () => {
  type Row = Pick<ITransaction, 'type' | 'status' | 'error' | 'rawError' | 'mayHaveSubmitted' | 'processingStartedAt'> &
    Partial<Pick<ITransaction, 'extraInputs'>>;
  const failed = (extra: Partial<Row> = {}): Row => ({ type: 'send', status: ITransactionStatus.Failed, ...extra });

  it.each<[string, Row]>([
    ['mayHaveSubmitted', failed({ mayHaveSubmitted: true })],
    [
      'a non-rotation row with the vault-shortfall error and mayHaveSubmitted',
      failed({ error: TRANSACTION_VAULT_SHORTFALL_ERROR, mayHaveSubmitted: true })
    ],
    ['the engine-recovered copy as error', failed({ error: TRANSACTION_ENGINE_RECOVERED_ERROR })],
    ['the stuck-reaper reason as error', failed({ error: TRANSACTION_STUCK_ERROR })],
    [
      'the stuck-reaper reason as rawError under a classifier prover rewrite',
      failed({ error: LOCAL_PROVER_FAILED_ERROR, rawError: TRANSACTION_STUCK_ERROR })
    ],
    ['the cold-start-sweep reason as error', failed({ error: TRANSACTION_INTERRUPTED_ON_STARTUP })],
    [
      'the cold-start-sweep reason as rawError under a classifier prover rewrite',
      failed({ error: LOCAL_PROVER_FAILED_ERROR, rawError: TRANSACTION_INTERRUPTED_ON_STARTUP })
    ],
    ['the not-landed-consume reason as error', failed({ error: TRANSACTION_INTERRUPTED_ERROR })],
    [
      'the not-landed-consume reason as rawError under a classifier prover rewrite',
      failed({ error: LOCAL_PROVER_FAILED_ERROR, rawError: TRANSACTION_INTERRUPTED_ERROR })
    ],
    ['the debug force-cancel reason as error', failed({ error: TRANSACTION_FORCE_CANCELLED_ERROR })],
    [
      'the debug force-cancel reason as rawError under a classifier prover rewrite',
      failed({ error: LOCAL_PROVER_FAILED_ERROR, rawError: TRANSACTION_FORCE_CANCELLED_ERROR })
    ],
    [
      'a user cancel the write stamp reached',
      failed({ error: USER_CANCELLED_TRANSACTION_REASON, processingStartedAt: 1_700_000_000 })
    ],
    [
      'a bridged-send whose fill is still pending, mayHaveSubmitted',
      failed({ type: 'bridged-send', mayHaveSubmitted: true, extraInputs: { epochStatus: 'pending' } })
    ],
    [
      'a bridged-send whose fill confirmed, mayHaveSubmitted',
      failed({ type: 'bridged-send', mayHaveSubmitted: true, extraInputs: { epochStatus: 'confirmed' } })
    ],
    [
      'a send row carrying the discard marker, mayHaveSubmitted',
      failed({ mayHaveSubmitted: true, extraInputs: { nodeDiscarded: true } })
    ],
    [
      'a rotation whose error names the discard but carries no marker, mayHaveSubmitted',
      failed({
        type: 'replace-hot-key',
        error: 'Guardian replace-hot-key 0xabc did not land: the node discarded it.',
        mayHaveSubmitted: true
      })
    ]
  ])('is true for %s', (_label, row) => {
    expect(isUnconfirmedFailure(row)).toBe(true);
  });

  it.each<[string, Row]>([
    ['a user cancel the write stamp never reached', failed({ error: USER_CANCELLED_TRANSACTION_REASON })],
    ['the expired-in-queue final reason', failed({ error: TRANSACTION_EXPIRED_ERROR })],
    ['the invalid-note final reason', failed({ error: INVALID_NOTE_ERROR })],
    ['an unclassified failure before the submit crossing', failed({ error: 'some other reason' })],
    ['a row that has not failed', { type: 'send', status: ITransactionStatus.Queued, error: TRANSACTION_STUCK_ERROR }],
    [
      'a shortfall rotation row with the vault-shortfall error and mayHaveSubmitted',
      failed({ type: 'replace-hot-key', error: TRANSACTION_VAULT_SHORTFALL_ERROR, mayHaveSubmitted: true })
    ],
    [
      'a shortfall rotation row with the raw kernel shortfall line as rawError and mayHaveSubmitted',
      failed({
        type: 'replace-hot-key',
        rawError: 'assertion failed with error code: 644413868907058392',
        mayHaveSubmitted: true
      })
    ],
    [
      'a bridged-send its own route evidence proves failed, mayHaveSubmitted (#1250)',
      failed({ type: 'bridged-send', mayHaveSubmitted: true, extraInputs: { epochStatus: 'failed' } })
    ],
    [
      'a rotation row with no extraInputs at all',
      { type: 'replace-hot-key', status: ITransactionStatus.Failed, error: 'guardian unreachable' }
    ],
    [
      'a switch-guardian row the node discarded, mayHaveSubmitted (#1233)',
      failed({ type: 'switch-guardian', mayHaveSubmitted: true, extraInputs: { nodeDiscarded: true } })
    ],
    [
      'a replace-hot-key row the node discarded, mayHaveSubmitted (#1233)',
      failed({ type: 'replace-hot-key', mayHaveSubmitted: true, extraInputs: { nodeDiscarded: true } })
    ],
    [
      'a update-procedure-threshold row the node discarded, mayHaveSubmitted (#1233)',
      failed({ type: 'update-procedure-threshold', mayHaveSubmitted: true, extraInputs: { nodeDiscarded: true } })
    ]
  ])('is false for %s', (_label, row) => {
    expect(isUnconfirmedFailure(row)).toBe(false);
  });
});

describe('isUnconfirmedFailure and isOutcomeUnconfirmed (#1081)', () => {
  const hex = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
  const failed = (overrides: Partial<ITransaction> = {}): ITransaction => ({
    id: 'r',
    type: 'send',
    accountId: 'a',
    status: ITransactionStatus.Failed,
    initiatedAt: 1,
    displayIcon: 'FAILED',
    error: 'Some failure',
    ...overrides
  });
  const entry = (overrides: Partial<ISubmitEvidence> = {}): ISubmitEvidence => ({
    attemptId: 'a',
    capturedAt: 1,
    source: 'stage',
    ...overrides
  });

  it('a proven row is not unconfirmed, although it still carries mayHaveSubmitted', () => {
    expect(isUnconfirmedFailure(failed({ mayHaveSubmitted: true }))).toBe(true);
    expect(isUnconfirmedFailure(failed({ mayHaveSubmitted: true, neverCommittedAt: 5 }))).toBe(false);
  });

  it('an Unconfirmed row is not confirmed, whatever else it holds', () => {
    expect(isOutcomeUnconfirmed(failed({ status: ITransactionStatus.Unconfirmed }))).toBe(true);
  });

  it('a Failed eligible row with an unresolved entry reads not confirmed; dead or retired entries do not', () => {
    expect(isOutcomeUnconfirmed(failed({ submitEvidence: [entry({ transactionId: hex(1) })] }))).toBe(true);
    expect(isOutcomeUnconfirmed(failed({ submitEvidence: [entry({ verdict: 'never-committed' })] }))).toBe(false);
    expect(isOutcomeUnconfirmed(failed({ submitEvidence: [entry({ preSubmitEnd: true })] }))).toBe(false);
    expect(
      isOutcomeUnconfirmed(failed({ submitEvidence: [entry(), entry({ attemptId: 'b', preSubmitEnd: true })] }))
    ).toBe(true);
    expect(isOutcomeUnconfirmed(failed({ submitEvidence: [entry()], neverCommittedAt: 5 }))).toBe(false);
  });

  // Only a Failed row's open entry speaks for it: the screens read this predicate for every row they show.
  it.each([
    ['Queued', ITransactionStatus.Queued],
    ['GeneratingTransaction', ITransactionStatus.GeneratingTransaction],
    ['Completed', ITransactionStatus.Completed]
  ])('a %s row with an open entry is not not-confirmed', (_label, status) => {
    expect(isOutcomeUnconfirmed(failed({ status, error: undefined, submitEvidence: [entry()] }))).toBe(false);
  });

  it('an ineligible row`s entries are inert, and a definite failure stays one', () => {
    expect(isOutcomeUnconfirmed(failed({ type: 'earn-deposit', submitEvidence: [entry()] }))).toBe(false);
    expect(isOutcomeUnconfirmed(failed({ restoredFromBackup: true, submitEvidence: [entry()] }))).toBe(false);
    expect(
      isOutcomeUnconfirmed(
        failed({
          type: 'bridged-send',
          extraInputs: { provider: 'agglayer', epochStatus: 'failed' },
          submitEvidence: [entry()]
        })
      )
    ).toBe(false);
  });
});

describe('a proof that kept going stale (#2060)', () => {
  it.each([
    ['at the stage that reads as a prover failure, delegated', 'proving', true],
    ['at the stage that reads as a prover failure, local', 'proving', false],
    ['on an extension row, whose stage stays at sending', 'sending', true]
  ] as const)('never blames the prover %s', (_label, stage, delegated) => {
    expect(resolveTransactionErrorMessage(new StaleProofError(), stage, delegated)).toBe(STALE_PROOF_ERROR);
  });

  it('reads the same through a wrapper', () => {
    const wrapped = new Error('wrapped', { cause: new StaleProofError() });
    expect(resolveTransactionErrorMessage(wrapped, 'proving', true)).toBe(STALE_PROOF_ERROR);
  });

  it('lets a kill in the chain win, since that pipeline may still submit', () => {
    const killed = new WasmClientPoisonedError('watchdog', new StaleProofError());
    expect(resolveTransactionErrorMessage(killed, 'proving', true)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
  });

  it('tells the user nothing went out and to try again', () => {
    expect(STALE_PROOF_ERROR).toMatch(/nothing was sent and no funds moved/);
    expect(STALE_PROOF_ERROR).toMatch(/try again/);
  });

  it('reads as Failed, not Not confirmed', () => {
    expect(isUnconfirmedFailure({ type: 'send', status: ITransactionStatus.Failed, error: STALE_PROOF_ERROR })).toBe(
      false
    );
  });
});

describe('an unreadable chain tip (#2193)', () => {
  it.each([
    ['at the stage that reads as a prover failure, delegated', 'proving', true],
    ['at the stage that reads as a prover failure, local', 'proving', false],
    ['on an extension row, whose stage stays at sending', 'sending', true]
  ] as const)('never blames the prover %s', (_label, stage, delegated) => {
    expect(resolveTransactionErrorMessage(new ProofFreshnessUnknownError(), stage, delegated)).toBe(
      PROOF_FRESHNESS_UNKNOWN_ERROR
    );
  });

  it('reads the same through a wrapper', () => {
    const wrapped = new Error('wrapped', { cause: new ProofFreshnessUnknownError() });
    expect(resolveTransactionErrorMessage(wrapped, 'proving', true)).toBe(PROOF_FRESHNESS_UNKNOWN_ERROR);
  });

  it('keeps the user copy while preserving rawError when caused by a network TypeError', () => {
    const networkFailure = new TypeError('Failed to fetch');
    const error = new ProofFreshnessUnknownError('Could not establish proof freshness: TypeError: Failed to fetch', {
      cause: networkFailure
    });
    expect(resolveTransactionErrorMessage(error, 'proving', false)).toBe(PROOF_FRESHNESS_UNKNOWN_ERROR);
    expect(formatRawTransactionError(error)).toContain('ProofFreshnessUnknownError:');
    expect(formatRawTransactionError(error)).toContain('TypeError: Failed to fetch');
  });

  it('lets a kill in the chain win, since that pipeline may still submit', () => {
    const killed = new WasmClientPoisonedError('watchdog', new ProofFreshnessUnknownError());
    expect(resolveTransactionErrorMessage(killed, 'proving', true)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
  });

  it('tells the user nothing went out and to try again', () => {
    expect(PROOF_FRESHNESS_UNKNOWN_ERROR).toMatch(/nothing was sent and no funds moved/);
    expect(PROOF_FRESHNESS_UNKNOWN_ERROR).toMatch(/try again/);
  });

  it('reads as Failed, not Not confirmed', () => {
    expect(
      isUnconfirmedFailure({ type: 'send', status: ITransactionStatus.Failed, error: PROOF_FRESHNESS_UNKNOWN_ERROR })
    ).toBe(false);
  });
});

describe('a sync or execute that failed on a re-execution (#2060)', () => {
  it.each([
    ['a dropped request, delegated', 'Failed to fetch', true],
    ['a dropped request, local', 'Failed to fetch', false],
    ['a timeout, delegated', 'sync timeout', true],
    ['a timeout, local', 'sync timeout', false]
  ])('keeps its own words at the proving stage: %s', (_label, message, delegated) => {
    const failure = markFailedReexecution(new Error(message));
    expect(resolveTransactionErrorMessage(failure, 'proving', delegated)).toBe(formatRawTransactionError(failure));
  });

  it('keeps the kernel copy a failed execute earns', () => {
    const shortfall = new Error('the amount of the asset in the vault is less than the amount to remove');
    expect(resolveTransactionErrorMessage(markFailedReexecution(shortfall), 'proving', true)).toBe(
      TRANSACTION_VAULT_SHORTFALL_ERROR
    );
  });

  it('leaves a kill as a kill, since that pipeline may still submit', () => {
    const killed = markFailedReexecution(new WasmClientPoisonedError('watchdog', new Error('evicted')));
    expect(resolveTransactionErrorMessage(killed, 'proving', true)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
  });

  it('leaves every other failure at the proving stage to the prover', () => {
    expect(resolveTransactionErrorMessage(new Error('Failed to fetch'), 'proving', true)).toBe(
      REMOTE_PROVER_FAILED_ERROR
    );
  });

  it('keeps OneClickDeadlineError raw instead of blaming the prover at the proving stage', () => {
    const expired = new OneClickDeadlineError(ONE_CLICK_EXPIRED_ERROR);
    expect(resolveTransactionErrorMessage(expired, 'proving', true)).toBe(formatRawTransactionError(expired));
    expect(resolveTransactionErrorMessage(expired, 'proving', true)).not.toBe(REMOTE_PROVER_FAILED_ERROR);
    expect(resolveTransactionErrorMessage(ONE_CLICK_EXPIRED_ERROR, 'proving', true)).toBe(ONE_CLICK_EXPIRED_ERROR);
    expect(resolveTransactionErrorMessage(ONE_CLICK_EXPIRED_ERROR, 'proving', true)).not.toBe(
      REMOTE_PROVER_FAILED_ERROR
    );
    const wrapped = new Error('submit gate refused', { cause: expired });
    expect(resolveTransactionErrorMessage(wrapped, 'proving', true)).toBe(formatRawTransactionError(wrapped));
  });
});

describe('isExecutionFailureMessage', () => {
  it.each([
    TRANSACTION_VAULT_SHORTFALL_ERROR,
    CLAIM_VAULT_SHORTFALL_ERROR,
    TRANSACTION_FEE_CONVERSION_INFO_MISSING_ERROR,
    TRANSACTION_FEE_COMMITMENT_MISMATCH_ERROR
  ])('matches execution failure copy: %s', message => {
    expect(isExecutionFailureMessage(message)).toBe(true);
  });

  it.each([REMOTE_PROVER_FAILED_ERROR, LOCAL_PROVER_FAILED_ERROR, PROVER_PROCEDURE_MISMATCH_ERROR, undefined])(
    'rejects prover errors and undefined: %s',
    message => {
      expect(isExecutionFailureMessage(message)).toBe(false);
    }
  );
});

describe('guardianHoldRetryMessage (#2060)', () => {
  // AM and PM are no zone, and a runner in UTC has no offset to print, so a bare GMT or UTC has to pass.
  const NAMES_A_ZONE = /\b(?:(?:GMT|UTC)(?:[+-]\d{1,2}(?::\d{2})?)?|(?![AP]M\b)[A-Z]{2,5})\b/;

  it('names an explicit zone or UTC offset', () => {
    expect(guardianHoldRetryMessage(Math.floor(Date.now() / 1000) + 600)).toMatch(NAMES_A_ZONE);
  });
});

describe('RotationGateConsumeRefusal', () => {
  it.each([ROTATION_PENDING_CONSUME_ERROR, ROTATION_FUNDING_NOTE_UNAVAILABLE_ERROR, ROTATION_FUNDING_NON_NATIVE_ERROR])(
    'lands on the row as written: %s',
    message => {
      expect(resolveTransactionErrorMessage(new RotationGateConsumeRefusal(message))).toBe(message);
    }
  );

  it('keeps its own text at a proving stage and over a shortfall reading', () => {
    const refusal = new RotationGateConsumeRefusal(
      'amount of the asset in the vault is less than the amount to remove'
    );
    expect(resolveTransactionErrorMessage(refusal, 'proving', true)).toBe(refusal.message);
  });

  it('is never read as a guardian outage, whatever its text (#779)', () => {
    // The requeue arm would retry a refusal until it expired, holding back the gate's claim or rotation meanwhile.
    expect(isGuardianOutage(new RotationGateConsumeRefusal('connection timed out'))).toBe(false);
  });
});

describe('ProposalEffectRefusedError', () => {
  // A raw text a classifier would take for an outage or a shortfall, so only the identity check can name it.
  const refusal = new ProposalEffectRefusedError(
    'consume',
    'connection reset; amount of the asset in the vault is less than the amount to remove',
    'Localized refusal'
  );

  it('shows its localized sentence at any stage and keeps the type and detail as its raw text', () => {
    expect(resolveTransactionErrorMessage(refusal, 'creating-proposal')).toBe('Localized refusal');
    expect(resolveTransactionErrorMessage(refusal, 'proving', true)).toBe('Localized refusal');
    expect(formatRawTransactionError(refusal)).toContain('Refused to sign this consume transaction: connection reset');
  });

  it('is never read as a guardian outage, so no requeue arm retries it (#2147)', () => {
    expect(isGuardianOutage(new ProposalEffectRefusedError('execute', 'connection reset by peer', 'Localized'))).toBe(
      false
    );
  });

  it('records explicit reasons, maps exact index.ts refusal details, and ignores invalid explicit reasons', () => {
    const cause = new Error('inner');
    const explicit = new ProposalEffectRefusedError('send', 'custom detail', 'Localized', {
      cause,
      reason: 'missing_summary'
    });
    expect(explicit.cause).toBe(cause);
    expect(snapshotProposalEffectRefusal(explicit)).toBe('missing_summary');
    expect(
      snapshotProposalEffectRefusal(
        new ProposalEffectRefusedError('send', 'the transaction has no request bytes of its own', 'Localized')
      )
    ).toBe('missing_request_bytes');
    expect(
      snapshotProposalEffectRefusal(
        new ProposalEffectRefusedError('earn-deposit', 'the transaction has no recorded note of its own', 'Localized')
      )
    ).toBe('missing_recorded_note');
    expect(
      snapshotProposalEffectRefusal(
        new ProposalEffectRefusedError(
          'send',
          'the Red Packet transaction has no valid recorded output notes',
          'Localized'
        )
      )
    ).toBe('claim_packet_notes_invalid');
    expect(
      snapshotProposalEffectRefusal(
        new ProposalEffectRefusedError('send', 'the transaction has no request bytes of its own', 'Localized', {
          reason: 'forged_reason' as never
        })
      )
    ).toBeUndefined();
    expect(snapshotProposalEffectRefusal(refusal)).toBeUndefined();
  });
});

describe('ProposalFeeUnknownError', () => {
  it('is an outage, and a kill wrapping it is not', () => {
    const unknown = new ProposalFeeUnknownError('Localized');
    const wrapped = Object.assign(new Error('could not read the chain fee'), { cause: unknown });
    expect(isGuardianOutage(unknown)).toBe(true);
    expect(isGuardianOutage(wrapped)).toBe(true);
    expect(isGuardianOutage(new WasmClientPoisonedError('realm-error', unknown))).toBe(false);
  });
});

describe('IgnoredInputNotesFeeUnknownError', () => {
  it('is treated as a guardian outage unless wrapped in a kill, and maps to outage/chainFeeUnknown copy', () => {
    const unknown = new IgnoredInputNotesFeeUnknownError();
    expect(isGuardianOutage(unknown)).toBe(true);
    expect(isGuardianOutage(new WasmClientPoisonedError('realm-error', unknown))).toBe(false);
    expect(resolveTransactionErrorMessage(unknown, 'creating-proposal', true)).toBe(GUARDIAN_UNREACHABLE_ERROR);
    expect(resolveTransactionErrorMessage(unknown, 'executing', true)).toBe(getMessage('chainFeeUnknown'));
  });
});

describe('the copy a row failed for an unknown chain fee shows', () => {
  const unknown = () => new ProposalFeeUnknownError('Localized: nothing was sent, try again');

  it.each(['sending', 'executing', 'proving', undefined] as const)(
    "is the localized sentence outside a Guardian proposal stage (stage '%s')",
    stage => {
      expect(resolveTransactionErrorMessage(unknown(), stage, true)).toBe('Localized: nothing was sent, try again');
    }
  );

  it.each(['creating-proposal', 'signing-proposal'] as const)(
    "stays the Guardian outage copy at the Guardian proposal stage '%s'",
    stage => {
      expect(resolveTransactionErrorMessage(unknown(), stage, false)).toBe(GUARDIAN_UNREACHABLE_ERROR);
    }
  );
});

describe('a failed proposal chain sync as an outage (#1442)', () => {
  it('reads as an outage, so a value-moving row requeues', () => {
    expect(isGuardianOutage(new ProposalChainSyncError(new TypeError('Failed to fetch')))).toBe(true);
  });
});

describe('a Guardian request timeout as an outage (#1313)', () => {
  const timeout = () =>
    new GuardianRequestTimeoutError('https://guardian.test/delta/proposal', GUARDIAN_REQUEST_TIMEOUT_MS);
  const wrap = (cause: Error) => Object.assign(new Error('could not create the proposal'), { cause });

  it('is an outage wherever it sits in the cause chain', () => {
    expect(isGuardianOutage(timeout())).toBe(true);
    expect(isGuardianOutage(wrap(timeout()))).toBe(true);
    expect(resolveTransactionErrorMessage(wrap(timeout()), 'creating-proposal')).toBe(GUARDIAN_UNREACHABLE_ERROR);
  });

  it('is never an outage under a killed pipeline, at any depth', () => {
    // A requeue would re-broadcast a write that may have submitted, and the copy would say it was not sent.
    const poisoned = new WasmClientPoisonedError('realm-error', timeout());
    const aborted = Object.assign(new OperationAbortedError('op-1', 'deadline'), { cause: timeout() });
    const terminated = Object.assign(new Error('WebClient terminated'), { cause: timeout() });
    expect(isGuardianOutage(poisoned)).toBe(false);
    expect(isGuardianOutage(aborted)).toBe(false);
    expect(isGuardianOutage(terminated)).toBe(false);
    expect(isGuardianOutage(wrap(poisoned))).toBe(false);
    expect(isGuardianOutage(wrap(aborted))).toBe(false);
    expect(isGuardianOutage(wrap(terminated))).toBe(false);
  });

  it('never reads a wrapped kill as an outage, even with no timeout in its chain', () => {
    const abort = new OperationAbortedError('op-1', 'deadline');
    const wrapped = Object.assign(new Error(`could not create the proposal: ${abort.message}`), { cause: abort });
    expect(isGuardianOutage(wrapped)).toBe(false);
    expect(resolveTransactionErrorMessage(wrapped, 'creating-proposal')).not.toBe(GUARDIAN_UNREACHABLE_ERROR);
  });

  it('ends on a cyclic cause chain', () => {
    const a: Error & { cause?: unknown } = new Error('a');
    const b: Error & { cause?: unknown } = new Error('b');
    a.cause = b;
    b.cause = a;
    expect(isGuardianOutage(a)).toBe(false);
  });
});

describe('a node that gave the leaf no usable answer (#2060)', () => {
  // web-sdk's `build_error_chain`: its context, `ClientError::RpcError`, the request, then the tonic status.
  const REQUEST = 'failed to sync chain: RPC error: grpc request failed for sync_chain_mmr: ';
  const EXECUTE_REQUEST = 'failed to execute transaction: RPC error: grpc request failed for get_account: ';
  const UNAVAILABLE = 'Miden node is unavailable; check that the node is running and reachable';
  const INTERNAL = 'Miden node returned an internal error; this is likely a node-side issue';
  const HEADER_MISSING = 'grpc-status header missing, mapped from HTTP status code';
  // idxdb-store's `await_js_value`. wasm-bindgen's Debug prints the rejection's name, message and stack, and Dexie
  // words an aborted transaction 'AbortError: <cause's name> <cause's message>'.
  const STORE_REJECTED = 'database-related non-query error: failed to apply state sync: ';

  it.each([
    ['the SDK naming an unavailable node', `${REQUEST}${UNAVAILABLE}`],
    ['the SDK timing a request out', `${REQUEST}request to Miden node timed out; the node may be under heavy load`],
    ['a dropped request the SDK has no status for', `${REQUEST}unknown error: `],
    ['a cancelled request', `${REQUEST}operation was cancelled`],
    ['an aborted request', `${REQUEST}operation was aborted`],
    ['a node-side failure', `${REQUEST}${INTERNAL}`],
    ['a rate limit', `${REQUEST}request was rate-limited or the node's resources are exhausted; retry after a delay`],
    [
      'an outage, whatever its status says',
      `${EXECUTE_REQUEST}${UNAVAILABLE}: code: 'The service is currently unavailable', message: "no healthy upstream"`
    ],
    ['a connection that never opened', 'failed to execute transaction: RPC error: failed to connect to the Miden node'],
    ['Chrome dropping a fetch', 'Failed to fetch'],
    ['WebKit dropping a fetch', 'Load failed'],
    ['WebKit losing a connection', 'The network connection was lost.'],
    ['a named read that failed on the network', `failed to fetch note script via RPC: ${REQUEST}${UNAVAILABLE}`],
    ['a gateway that is struggling', 'transport error: status code 503'],
    [
      'a failed connection under the data store wrapper, which only sounds like the store',
      'failed to execute transaction: data store error: failed to fetch storage map via RPC: ' +
        'failed to connect to the Miden node'
    ],
    [
      'an outage whose status quotes the store, since the kind decides a request',
      `${REQUEST}${UNAVAILABLE}: code: 'The service is currently unavailable', ` +
        `message: "storage error: ${STORE_REJECTED}"`
    ]
  ])('reads %s as an outage', (_label, message) => {
    expect(isNodeOutage(new Error(message))).toBe(true);
  });

  it.each([
    [
      'a store that ran out of quota',
      `failed to sync chain: storage error: ${STORE_REJECTED}` +
        'JsValue(AbortError: QuotaExceededError The quota has been exceeded.)'
    ],
    [
      'an aborted IndexedDB transaction',
      `failed to sync chain: storage error: ${STORE_REJECTED}JsValue(AbortError: Transaction aborted)`
    ],
    [
      'a rejection whose stack prints a 5xx line',
      `failed to sync chain: storage error: ${STORE_REJECTED}JsValue(ConstraintError: Key already exists\n` +
        'ConstraintError: Key already exists\n    at put (https://wallet.test/assets/Cargo-2c1.js:512:17))'
    ],
    [
      'the same failure through the data store',
      'failed to execute transaction: transaction execution failed: failed to fetch transaction inputs from the data ' +
        `store: store error: ${STORE_REJECTED}JsValue(AbortError: Transaction aborted)`
    ],
    [
      'a StoreError the SDK reports bare',
      `failed to get setting value from the store: ${STORE_REJECTED}JsValue(AbortError: Transaction aborted)`
    ],
    ['a block number the store prints', 'failed to sync chain: storage error: block header for block 512 not found'],
    ['the data store printing one', 'failed to fetch inputs: store error: block header for block 512 not found']
  ])('reads %s as no statement about the node', (_label, message) => {
    expect(isNodeOutage(new Error(message))).toBe(false);
  });

  it('reads the outage at any depth, and off a value that is not an Error', () => {
    expect(isNodeOutage(new Error('could not execute', { cause: new TypeError('Failed to fetch') }))).toBe(true);
    expect(isNodeOutage('Failed to fetch')).toBe(true);
  });

  it.each([
    [
      'a read of the local store the SDK named',
      'failed to fetch transaction inputs from the data store: account with id 0xabc not found in data store'
    ],
    ['a request that can never succeed', `${HEADER_MISSING} 404`],
    ['a node that refused', `${REQUEST}invalid request parameters`],
    [
      'a note the node does not hold',
      'failed to execute transaction: RPC error: note 0xabc was not found on the Miden node'
    ],
    [
      'an answer the SDK cannot read',
      'failed to sync chain: RPC error: received an invalid response from the Miden node: missing block header'
    ],
    [
      'an answer that does not decode',
      'failed to sync chain: RPC error: failed to deserialize response from the Miden node: eof'
    ],
    [
      'a client the node does not support',
      'failed to sync chain: RPC error: accept header validation failed: server rejected request - please check your ' +
        'version and network settings (client version: 0.17.5, genesis commitment: 0xabc)'
    ],
    [
      'a gateway that rejects the bytes',
      `${REQUEST}${INTERNAL}: code: 'Internal error', message: "${HEADER_MISSING} 400"`
    ],
    [
      // Base ended these at once. A gateway's refusal the SDK words as a node's stays on that side of the lopsided cost.
      'a gateway refusal the SDK words as the node refusing',
      `${REQUEST}permission denied: code: 'The caller does not have permission to execute the specified operation', ` +
        `message: "${HEADER_MISSING} 403"`
    ],
    [
      'a kernel failure, whatever its diagnostic prints',
      'failed to execute transaction: transaction execution failed: failed to execute transaction kernel program:\n' +
        '  x connection assertion failed\n 512 |   exec.note::abort'
    ],
    ['a kernel failure read by its code', `execution failed: ${ERR_FEE_CONVERSION_INFO_COMMITMENT_MISMATCH_CODE} 503`],
    ['a prover that lacks a procedure', 'procedure with root digest 0xabc could not be found: connection']
  ])('leaves %s to the terminal path', (_label, message) => {
    expect(isNodeOutage(new Error(message))).toBe(false);
  });

  // The gRPC kinds that answer the request, each with tonic's own text for the code.
  it.each([
    ['resource not found', 'Some requested entity was not found'],
    ['invalid request parameters', 'Client specified an invalid argument'],
    ['permission denied', 'The caller does not have permission to execute the specified operation'],
    ['resource already exists', 'Some entity that we attempted to create already exists'],
    ['precondition failed', "The system is not in a state required for the operation's execution"],
    [
      'the requested method is not implemented by this version of the Miden node',
      'Operation is not implemented or not supported'
    ],
    [
      'request was rejected as unauthenticated; check your credentials and connection settings',
      'The request does not have valid authentication credentials'
    ],
    ['operation was attempted past the valid range', 'Operation was attempted past the valid range'],
    ['unrecoverable data loss or corruption', 'Unrecoverable data loss or corruption']
  ])('reads a node that answered "%s" by that kind alone, not by what its message prints', (kind, code) => {
    for (const request of [REQUEST, EXECUTE_REQUEST]) {
      expect(isNodeOutage(new Error(`${request}${kind}`))).toBe(false);
      const printed = `${request}${kind}: code: '${code}', message: "connection timed out at block 512"`;
      expect(isNodeOutage(new Error(printed))).toBe(false);
    }
  });

  it('reads a kind this SDK does not name as an answer, the cheap side of the lopsided cost', () => {
    expect(isNodeOutage(new Error(`${REQUEST}the node has moved on: connection`))).toBe(false);
  });

  it('is no statement about the node when a Guardian went silent', () => {
    const timeout = new GuardianRequestTimeoutError('https://guardian.test/delta', GUARDIAN_REQUEST_TIMEOUT_MS);
    expect(isNodeOutage(timeout)).toBe(false);
    expect(isNodeOutage(new Error('the send failed', { cause: timeout }))).toBe(false);
  });

  it('is never an outage under a killed pipeline, at any depth', () => {
    // The abandoned pipeline may still submit, and every kill reads as transport-shaped text.
    const poisoned = new WasmClientPoisonedError('watchdog', new TypeError('Failed to fetch'));
    const aborted = new OperationAbortedError('op-1', 'deadline');
    for (const kill of [poisoned, aborted]) {
      expect(isNodeOutage(kill)).toBe(false);
      expect(isNodeOutage(new Error('transport error', { cause: kill }))).toBe(false);
    }
  });
});

describe('formatRawTransactionError', () => {
  it('prints each link of the cause chain, and a trailing non-Error value as text', () => {
    const chain = new Error('outer', { cause: new TypeError('middle', { cause: new RangeError('inner') }) });
    expect(formatRawTransactionError(chain)).toBe(
      'Error: outer <- caused by TypeError: middle <- caused by RangeError: inner'
    );
    expect(formatRawTransactionError(new Error('outer', { cause: 'socket hang up' }))).toBe(
      'Error: outer <- caused by socket hang up'
    );
  });

  it('stops at the first link that is not an Error', () => {
    const chain = new Error('outer', { cause: { code: 7, cause: new Error('hidden') } });
    expect(formatRawTransactionError(chain)).toBe('Error: outer <- caused by [object Object]');
  });

  it('prints at most five links', () => {
    let deep = new Error('link 6');
    for (let i = 5; i >= 0; i--) deep = new Error(`link ${i}`, { cause: deep });
    expect(formatRawTransactionError(deep)).toBe([0, 1, 2, 3, 4].map(i => `Error: link ${i}`).join(' <- caused by '));
  });
});

describe('an error whose cause getter throws (#1313)', () => {
  const withThrowingCause = <T extends Error>(error: T): T =>
    Object.defineProperty(error, 'cause', {
      get() {
        throw new Error('boom');
      }
    });

  const proposal = () => withThrowingCause(new Error('could not create the proposal'));

  it('is classified from the links before the getter', () => {
    expect(() => isGuardianOutage(proposal())).not.toThrow();
    expect(isGuardianOutage(proposal())).toBe(false);
  });

  it('is printed from the links before the getter', () => {
    expect(formatRawTransactionError(proposal())).toBe('Error: could not create the proposal');
  });

  it('drops only the text of a link whose name cannot be read', () => {
    const unreadable = Object.defineProperty(new Error('outer', { cause: new Error('inner') }), 'name', {
      get() {
        throw new Error('boom');
      }
    });
    expect(formatRawTransactionError(unreadable)).toBe('Error: inner');
  });

  it('still reads a deadline kill as a recovered engine', () => {
    const aborted = withThrowingCause(new OperationAbortedError('op-1', 'deadline'));
    expect(resolveTransactionErrorMessage(aborted, 'creating-proposal')).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
  });
});

describe('offscreen deadline evidence (#2203)', () => {
  it.each([false, true])('keeps deadline facts out of the warning (wrapped=%s)', wrapped => {
    const abort = new OperationAbortedError('op-1', 'deadline', {
      started: true,
      deadline: { owner: 'own', timer: 'started', killer: 'write' }
    });
    annotateOffscreenDeadline(abort, {
      offscreenDeadlineMethod: 'guardianPipeline',
      offscreenDeadlineStage: 'proving'
    });
    if (wrapped) abort.cause = new Error('inner');
    const error = wrapped ? new Error('outer', { cause: abort }) : abort;
    const expected = wrapped ? `Error: outer <- caused by ${abort} <- caused by Error: inner` : String(abort);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(resolveTransactionErrorMessage(error, 'proving', true)).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
      expect(warn).toHaveBeenCalledWith('[transaction] error classified, raw cause:', expected);
    } finally {
      warn.mockRestore();
    }
  });

  it('distinguishes own and collateral deadlines with the same id', () => {
    const own = new OperationAbortedError('op-1', 'deadline', {
      started: true,
      deadline: { owner: 'own', timer: 'started', killer: 'write' }
    });
    const collateral = new OperationAbortedError('op-1', 'deadline', {
      started: true,
      deadline: { owner: 'collateral', timer: 'started', killer: 'write' }
    });
    expect(formatRawTransactionError(own)).toBe(
      'OperationAbortedError: Offscreen operation op-1 aborted (deadline)' +
        ' [offscreen deadline: owner=own; timer=started; trigger=write; method=unobserved; stage=not_observed]'
    );
    expect(formatRawTransactionError(collateral)).toBe(
      'OperationAbortedError: Offscreen operation op-1 aborted (deadline)' +
        ' [offscreen deadline: owner=collateral; timer=started; trigger=write; method=unobserved; stage=not_observed]'
    );
    expect(formatRawTransactionError(own)).not.toBe(formatRawTransactionError(collateral));
  });

  it('retains every timer phase and trigger for both deadline reasons', () => {
    const timers: OffscreenDeadlineTimer[] = ['dispatch', 'backstop', 'started', 'resumed'];
    const triggers: Array<'read' | 'write'> = ['read', 'write'];
    const reasons: Array<'deadline' | 'deadline-no-kill'> = ['deadline', 'deadline-no-kill'];
    for (const timer of timers) {
      for (const killer of triggers) {
        for (const reason of reasons) {
          const abort = new OperationAbortedError('op-1', reason, {
            started: true,
            deadline: { owner: 'own', timer, killer }
          });
          expect(formatRawTransactionError(abort)).toBe(
            `OperationAbortedError: Offscreen operation op-1 aborted (${reason})` +
              ` [offscreen deadline: owner=own; timer=${timer}; trigger=${killer}; method=unobserved; stage=not_observed]`
          );
        }
      }
    }
    const ordinary = Object.assign(new Error('ordinary'), {
      facts: { started: true, deadline: { owner: 'own', timer: 'started', killer: 'write' } }
    });
    expect(formatRawTransactionError(ordinary)).toBe('Error: ordinary');
  });

  it('uses only validated observations from the matching error link', () => {
    const facts: OffscreenAbortFacts = {
      started: true,
      deadline: { owner: 'own', timer: 'started', killer: 'write' }
    };
    const abort = new OperationAbortedError('op-1', 'deadline', facts);
    annotateOffscreenDeadline(abort, {
      offscreenDeadlineMethod: 'guardianPipeline',
      offscreenDeadlineStage: 'creating-proposal'
    });
    expect(formatRawTransactionError(new Error('outer', { cause: abort }))).toBe(
      'Error: outer <- caused by OperationAbortedError: Offscreen operation op-1 aborted (deadline)' +
        ' [offscreen deadline: owner=own; timer=started; trigger=write; method=guardianPipeline; stage=creating-proposal]'
    );

    const unannotated = Object.assign(new OperationAbortedError('op-1', 'deadline', facts), {
      offscreenDeadlineMethod: 'sendTransaction',
      offscreenDeadlineStage: 'executing'
    });
    const wrapper = new Error('outer', { cause: unannotated });
    annotateOffscreenDeadline(wrapper, {
      offscreenDeadlineMethod: 'newTransaction',
      offscreenDeadlineStage: 'proving'
    });
    expect(formatRawTransactionError(wrapper)).toBe(
      'Error: outer <- caused by OperationAbortedError: Offscreen operation op-1 aborted (deadline)' +
        ' [offscreen deadline: owner=own; timer=started; trigger=write; method=unobserved; stage=not_observed]'
    );

    const invalid = new OperationAbortedError('op-1', 'deadline', facts);
    annotateOffscreenDeadline(invalid, {
      offscreenDeadlineMethod: 'INVALID_METHOD',
      offscreenDeadlineStage: 'INVALID_STAGE'
    });
    expect(formatRawTransactionError(invalid)).toBe(
      'OperationAbortedError: Offscreen operation op-1 aborted (deadline)' +
        ' [offscreen deadline: owner=own; timer=started; trigger=write; method=unobserved; stage=not_observed]'
    );

    const reconstructed = Object.assign(new Error('reconstructed'), {
      name: 'OperationAbortedError',
      reason: 'deadline',
      facts
    });
    expect(Object.getPrototypeOf(reconstructed)).toBe(Error.prototype);
    expect(formatRawTransactionError(reconstructed)).toBe(
      'OperationAbortedError: reconstructed' +
        ' [offscreen deadline: owner=own; timer=started; trigger=write; method=unobserved; stage=not_observed]'
    );
  });

  it('prints explicit unknowns without invoking hostile diagnostic fields', () => {
    const canary = 'DIAGNOSTIC_CANARY';
    const valid = { owner: 'own', timer: 'started', killer: 'write' };
    const cases: Array<{ facts: unknown; suffix: string }> = [
      {
        facts: undefined,
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=unavailable; trigger=unavailable; method=unobserved; stage=not_observed]'
      },
      {
        facts: { started: true },
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=unavailable; trigger=unavailable; method=unobserved; stage=not_observed]'
      },
      {
        facts: 7,
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=unavailable; trigger=unavailable; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: { owner: 'own' } },
        suffix:
          ' [offscreen deadline: owner=own; timer=unavailable; trigger=unavailable; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: { timer: 'resumed' } },
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=resumed; trigger=unavailable; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: { killer: 'read' } },
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=unavailable; trigger=read; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: { ...valid, owner: canary } },
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=started; trigger=write; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: { ...valid, timer: canary } },
        suffix:
          ' [offscreen deadline: owner=own; timer=unavailable; trigger=write; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: { ...valid, killer: canary } },
        suffix:
          ' [offscreen deadline: owner=own; timer=started; trigger=unavailable; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: { ...valid, extra: canary }, extra: canary },
        suffix: ' [offscreen deadline: owner=own; timer=started; trigger=write; method=unobserved; stage=not_observed]'
      },
      {
        facts: Object.setPrototypeOf({}, { deadline: valid }),
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=unavailable; trigger=unavailable; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: Object.setPrototypeOf({ timer: 'started', killer: 'write' }, { owner: 'own' }) },
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=started; trigger=write; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: Object.setPrototypeOf({ owner: 'own', killer: 'write' }, { timer: 'started' }) },
        suffix:
          ' [offscreen deadline: owner=own; timer=unavailable; trigger=write; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: Object.setPrototypeOf({ owner: 'own', timer: 'started' }, { killer: 'write' }) },
        suffix:
          ' [offscreen deadline: owner=own; timer=started; trigger=unavailable; method=unobserved; stage=not_observed]'
      }
    ];
    const throwingGetter = () =>
      jest.fn(() => {
        throw new Error(canary);
      });
    const getters = {
      facts: throwingGetter(),
      deadline: throwingGetter(),
      owner: throwingGetter(),
      timer: throwingGetter(),
      killer: throwingGetter()
    };
    cases.push(
      {
        facts: Object.defineProperty({}, 'deadline', { get: getters.deadline }),
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=unavailable; trigger=unavailable; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: Object.defineProperty({ ...valid }, 'owner', { get: getters.owner }) },
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=started; trigger=write; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: Object.defineProperty({ ...valid }, 'timer', { get: getters.timer }) },
        suffix:
          ' [offscreen deadline: owner=own; timer=unavailable; trigger=write; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: Object.defineProperty({ ...valid }, 'killer', { get: getters.killer }) },
        suffix:
          ' [offscreen deadline: owner=own; timer=started; trigger=unavailable; method=unobserved; stage=not_observed]'
      }
    );
    const descriptorTrap = jest.fn(() => {
      throw new Error(canary);
    });
    const propertyTrap = throwingGetter();
    const unreadable = new Proxy({}, { getOwnPropertyDescriptor: descriptorTrap, get: propertyTrap });
    cases.push(
      {
        facts: unreadable,
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=unavailable; trigger=unavailable; method=unobserved; stage=not_observed]'
      },
      {
        facts: { deadline: unreadable },
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=unavailable; trigger=unavailable; method=unobserved; stage=not_observed]'
      }
    );
    const errors: Array<{ error: Error; suffix: string }> = cases.map(({ facts, suffix }) => ({
      error: Object.defineProperty(new OperationAbortedError('op-1', 'deadline'), 'facts', { value: facts }),
      suffix
    }));
    const inheritedFacts = new OperationAbortedError('op-1', 'deadline');
    Reflect.deleteProperty(inheritedFacts, 'facts');
    Object.setPrototypeOf(inheritedFacts, Object.assign(new Error(), { facts: { deadline: valid } }));
    errors.push(
      {
        error: Object.defineProperty(new OperationAbortedError('op-1', 'deadline'), 'facts', { get: getters.facts }),
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=unavailable; trigger=unavailable; method=unobserved; stage=not_observed]'
      },
      {
        error: inheritedFacts,
        suffix:
          ' [offscreen deadline: owner=unavailable; timer=unavailable; trigger=unavailable; method=unobserved; stage=not_observed]'
      }
    );
    for (const { error, suffix } of errors) {
      Object.defineProperty(error, 'cause', { value: new Error('inner') });
      const output = formatRawTransactionError(error);
      expect(output).toBe(
        `OperationAbortedError: Offscreen operation op-1 aborted (deadline)${suffix} <- caused by Error: inner`
      );
      expect(output).not.toContain(canary);
      const appended = output.slice(
        'OperationAbortedError: Offscreen operation op-1 aborted (deadline)'.length,
        -' <- caused by Error: inner'.length
      );
      expect(appended).toMatch(/^ \[offscreen deadline: [\x20-\x7e]+\]$/);
      expect(appended.length).toBeLessThan(200);
    }
    for (const getter of Object.values(getters)) expect(getter).not.toHaveBeenCalled();
    expect(propertyTrap).not.toHaveBeenCalled();
  });

  it('keeps deadline facts within the existing cause-chain boundary', () => {
    const abort = new OperationAbortedError('op-1', 'deadline', {
      started: true,
      deadline: { owner: 'own', timer: 'started', killer: 'write' }
    });
    const suffix =
      ' [offscreen deadline: owner=own; timer=started; trigger=write; method=unobserved; stage=not_observed]';
    const wrapper = new Error('outer', { cause: abort });
    Object.defineProperty(abort, 'cause', { value: wrapper });
    const cyclic = formatRawTransactionError(wrapper);
    expect(cyclic).toBe(
      `Error: outer <- caused by OperationAbortedError: Offscreen operation op-1 aborted (deadline)${suffix}`
    );
    expect(cyclic.match(/\[offscreen deadline:/g)).toHaveLength(1);

    const leaf = new OperationAbortedError('op-1', 'deadline', {
      started: true,
      deadline: { owner: 'own', timer: 'started', killer: 'write' }
    });
    let fifth: Error = leaf;
    for (let i = 4; i >= 1; i--) fifth = new Error(`w${i}`, { cause: fifth });
    const fifthOutput = formatRawTransactionError(fifth);
    expect(fifthOutput).toBe(
      'Error: w1 <- caused by Error: w2 <- caused by Error: w3 <- caused by Error: w4 <- caused by ' +
        `OperationAbortedError: Offscreen operation op-1 aborted (deadline)${suffix}`
    );
    expect(fifthOutput.match(/\[offscreen deadline:/g)).toHaveLength(1);
    expect(formatRawTransactionError(new Error('w0', { cause: fifth }))).toBe(
      'Error: w0 <- caused by Error: w1 <- caused by Error: w2 <- caused by Error: w3 <- caused by Error: w4'
    );
    const ordinary = new Error('w1', {
      cause: new Error('w2', { cause: new Error('w3', { cause: new Error('w4', { cause: new Error('w5') }) }) })
    });
    expect(formatRawTransactionError(ordinary)).toBe(
      'Error: w1 <- caused by Error: w2 <- caused by Error: w3 <- caused by Error: w4 <- caused by Error: w5'
    );
    expect(formatRawTransactionError(new Error('outer', { cause: 'leaf' }))).toBe('Error: outer <- caused by leaf');

    const timers: OffscreenDeadlineTimer[] = ['dispatch', 'backstop', 'started', 'resumed'];
    const owners: Array<'own' | 'collateral'> = ['own', 'collateral'];
    const triggers: Array<'read' | 'write'> = ['read', 'write'];
    const methods = ['sendTransaction', 'swapTransaction', 'consumeNoteId', 'newTransaction', 'guardianPipeline'];
    for (const owner of owners) {
      for (const timer of timers) {
        for (const killer of triggers) {
          for (const method of methods) {
            const bounded = new OperationAbortedError('op-1', 'deadline', {
              started: true,
              deadline: { owner, timer, killer }
            });
            annotateOffscreenDeadline(bounded, {
              offscreenDeadlineMethod: method,
              offscreenDeadlineStage: 'registering-guardian'
            });
            const output = formatRawTransactionError(bounded);
            const appended = output.slice('OperationAbortedError: Offscreen operation op-1 aborted (deadline)'.length);
            expect(appended).toMatch(/^ \[offscreen deadline: [\x20-\x7e]+\]$/);
            expect(appended.length).toBeLessThan(200);
          }
        }
      }
    }
  });

  it('keeps deadline classification and nondeadline strings unchanged', () => {
    const owners: Array<'own' | 'collateral'> = ['own', 'collateral'];
    const reasons: Array<'deadline' | 'deadline-no-kill'> = ['deadline', 'deadline-no-kill'];
    for (const owner of owners) {
      for (const reason of reasons) {
        const abort = new OperationAbortedError('op-1', reason, {
          started: true,
          deadline: { owner, timer: 'started', killer: 'write' }
        });
        for (const error of [abort, new TypeError('Failed to fetch', { cause: abort })]) {
          expect(isGuardianOutage(error)).toBe(false);
          expect(isNodeOutage(error)).toBe(false);
          expect(isProverProcedureMismatch(error)).toBe(false);
          expect(resolveTransactionErrorMessage(error, 'creating-proposal')).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
        }
      }
    }
    for (const reason of ['transport', 'doc-closed']) {
      const abort = new OperationAbortedError('op-1', reason, {
        started: true,
        deadline: { owner: 'own', timer: 'started', killer: 'write' }
      });
      expect(formatRawTransactionError(abort)).toBe(
        `OperationAbortedError: Offscreen operation op-1 aborted (${reason})`
      );
    }
    const ordinary = Object.assign(new Error('ordinary'), {
      reason: 'deadline',
      facts: { started: true, deadline: { owner: 'own', timer: 'started', killer: 'write' } }
    });
    expect(formatRawTransactionError(ordinary)).toBe('Error: ordinary');
    expect(formatRawTransactionError('primitive')).toBe('primitive');
    expect(formatRawTransactionError(new Error('outer', { cause: new TypeError('inner') }))).toBe(
      'Error: outer <- caused by TypeError: inner'
    );
  });
});
