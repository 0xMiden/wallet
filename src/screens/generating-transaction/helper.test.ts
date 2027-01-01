import { NoteType } from '@miden-sdk/miden-sdk/lazy';

import { getMessage, getNumberSymbols } from 'lib/i18n/core';
import {
  BridgedSendTransaction,
  ITransactionStatus,
  SendTransaction,
  type IOneClickPhase,
  type IOneClickTrackingData,
  type ITransaction,
  type ITransactionStage,
  type ITransactionType
} from 'lib/miden/db/types';
import {
  CLAIM_VAULT_SHORTFALL_ERROR,
  LOCAL_PROVER_FAILED_ERROR,
  PROOF_FRESHNESS_UNKNOWN_ERROR,
  PROVER_PROCEDURE_MISMATCH_ERROR,
  REMOTE_PROVER_FAILED_ERROR,
  REMOTE_PROVER_TIMEOUT_ERROR,
  STALE_PROOF_ERROR,
  SUBMIT_CROSSING_UNRECORDED_ERROR,
  TRANSACTION_FEE_COMMITMENT_MISMATCH_ERROR,
  TRANSACTION_FEE_CONVERSION_INFO_MISSING_ERROR,
  TRANSACTION_VAULT_SHORTFALL_ERROR
} from 'lib/miden/transaction/constants';
import { NoteTypeEnum } from 'lib/miden/types';
import { ONE_CLICK_EXPIRED_ERROR } from 'lib/one-click/deadline';

import {
  DIRECT_SWITCH_TRANSACTION_STEPS,
  GUARDIAN_TRANSACTION_STEPS,
  STANDARD_TRANSACTION_STEPS,
  stepsForFlow
} from './constants';
import {
  formatMarketDepositUsdcx,
  formatStepSeconds,
  getActiveStepIndex,
  getFailedStepLabelKey,
  getMarketDepositStepStates,
  getNearIntentsSendStepState,
  getProcessingTitleKey,
  getStageDescriptionKey,
  getStageTitleKey,
  getStepDurationsMs,
  getTransactionStepState,
  isDirectGuardianSwitch,
  isUnconfirmedGuardianSwitch,
  marketDepositOf,
  nearIntentsDeliveredText,
  nearIntentsDeliveryFailureKeys,
  nearIntentsDeliveryOutcome,
  nearIntentsDeliveryReason,
  nearIntentsDestinationName,
  nearIntentsMinimumText,
  nearIntentsOutputText,
  nearIntentsQuotedText,
  nearIntentsSentText,
  nearIntentsSendTracking,
  resolveMarketDepositReturnPath,
  waitsToDeliverNote
} from './helper';

jest.mock('lib/i18n/core', () => ({ ...jest.requireActual('lib/i18n/core'), getNumberSymbols: jest.fn() }));

// The SDK's real values: `Private` is 0, which a string compare reads as public.
jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual('../../../__mocks__/wasmMock.js'),
  NoteType: { Private: 0, Public: 1 }
}));

describe('getActiveStepIndex', () => {
  it('returns steps.length once the tx is complete', () => {
    expect(getActiveStepIndex(GUARDIAN_TRANSACTION_STEPS, 'proving', true)).toBe(GUARDIAN_TRANSACTION_STEPS.length);
  });

  it('treats the terminal stages as fully done', () => {
    expect(getActiveStepIndex(GUARDIAN_TRANSACTION_STEPS, 'complete', false)).toBe(GUARDIAN_TRANSACTION_STEPS.length);
    expect(getActiveStepIndex(GUARDIAN_TRANSACTION_STEPS, 'guardian-synced', false)).toBe(
      GUARDIAN_TRANSACTION_STEPS.length
    );
  });

  it.each<[ITransactionStage | undefined, number]>([
    [undefined, 0],
    ['syncing', 0],
    ['creating-proposal', 0],
    ['signing-proposal', 0],
    // Offline rotation: hot+cold sign locally, so this replaces
    // `signing-proposal` on that path and owns the same step.
    ['signing-locally', 0],
    // Stamped at pickup, before the proposal: in the proof step it ticked the approval and then took the tick back (#2509).
    ['sending', 0],
    ['executing', 1],
    ['proving', 1],
    ['submitting', 2],
    ['confirming', 3],
    ['registering-guardian', 3],
    ['delivering', 3],
    ['guardian-syncing', 3]
  ])('maps guardian stage %s onto step %i', (stage, expected) => {
    expect(getActiveStepIndex(GUARDIAN_TRANSACTION_STEPS, stage, false)).toBe(expected);
  });

  it.each([
    ['GUARDIAN_TRANSACTION_STEPS', GUARDIAN_TRANSACTION_STEPS],
    ['DIRECT_SWITCH_TRANSACTION_STEPS', DIRECT_SWITCH_TRANSACTION_STEPS]
  ])('keeps %s sending on step 0 without a post-proposal stamp', (_label, steps) => {
    expect(getActiveStepIndex(steps, 'sending', false)).toBe(0);
    expect(getActiveStepIndex(steps, 'sending', false, {})).toBe(0);
    expect(getActiveStepIndex(steps, 'sending', false, { syncing: 1 })).toBe(0);
  });

  it.each(['signing-proposal', 'signing-locally', 'executing', 'proving', 'submitting'] as const)(
    'advances sending to step 1 once %s is stamped',
    stamped => {
      expect(getActiveStepIndex(GUARDIAN_TRANSACTION_STEPS, 'sending', false, { [stamped]: 1 })).toBe(1);
      expect(getActiveStepIndex(DIRECT_SWITCH_TRANSACTION_STEPS, 'sending', false, { [stamped]: 1 })).toBe(1);
    }
  );

  // The Guardian sync finishing is not the end of a private send: its commit wait and relay follow, as a step of
  // their own, so the sync ticks only its own step rather than every step done and then one back (#1492).
  it('keeps a private send on its delivery step once the Guardian sync is done (#1492)', () => {
    const steps = stepsForFlow(true, false, true);
    expect(steps).toHaveLength(5);
    expect(getActiveStepIndex(steps, 'guardian-syncing', false)).toBe(3);
    expect(getActiveStepIndex(steps, 'guardian-synced', false)).toBe(4);
    expect(getActiveStepIndex(steps, 'confirming', false)).toBe(4);
    expect(getActiveStepIndex(steps, 'delivering', false)).toBe(4);
    expect(getActiveStepIndex(steps, 'complete', false)).toBe(5);
  });

  it('maps standard-send stages to its two steps', () => {
    expect(getActiveStepIndex(STANDARD_TRANSACTION_STEPS, 'proving', false)).toBe(0);
    expect(getActiveStepIndex(STANDARD_TRANSACTION_STEPS, 'submitting', false)).toBe(1);
  });

  // A standard send or execute also waits for the commit and relays a private note, and falling back to the first
  // step would show the proof as being generated again.
  it('keeps a standard row on its last step through the commit wait and the relay', () => {
    expect(getActiveStepIndex(STANDARD_TRANSACTION_STEPS, 'confirming', false)).toBe(1);
    expect(getActiveStepIndex(STANDARD_TRANSACTION_STEPS, 'delivering', false)).toBe(1);
  });

  it('falls back to the first step for an undefined or unowned stage', () => {
    expect(getActiveStepIndex(STANDARD_TRANSACTION_STEPS, undefined, false)).toBe(0);
    // 'guardian-syncing' is not part of the standard step set.
    expect(getActiveStepIndex(STANDARD_TRANSACTION_STEPS, 'guardian-syncing', false)).toBe(0);
  });
});

describe('formatStepSeconds (#2060)', () => {
  afterEach(() => {
    jest.mocked(getNumberSymbols).mockReset();
  });

  it.each([
    [2_345, '2.3'],
    [1_500, '1.5'],
    [2_000, '2.0'],
    [40, '0.0'],
    [61_050, '61.1']
  ])('reads %i ms as %s', (ms, expected) => {
    jest.mocked(getNumberSymbols).mockReturnValue({ decimal: '.', group: ',' } as ReturnType<typeof getNumberSymbols>);

    expect(formatStepSeconds(ms)).toBe(expected);
  });

  it('writes the fraction in the wallet locale', () => {
    jest.mocked(getNumberSymbols).mockReturnValue({ decimal: ',', group: '.' } as ReturnType<typeof getNumberSymbols>);

    expect(formatStepSeconds(2_345)).toBe('2,3');
  });
});

describe('getStepDurationsMs', () => {
  it('spans each step from its startStage to the next step start, and the last to `complete`', () => {
    const durations = getStepDurationsMs(GUARDIAN_TRANSACTION_STEPS, {
      'creating-proposal': 100,
      proving: 400,
      submitting: 900,
      'guardian-syncing': 1_500,
      complete: 1_800
    });
    expect(durations).toEqual([300, 500, 600, 300]);
  });

  // The offline rotation never stamps `creating-proposal` — it signs locally
  // instead — so step 0 had no start boundary and rendered no duration at all on
  // the one path where the user is most likely to be watching the clock.
  it('times the first guardian step from `signing-locally` on the offline path', () => {
    const durations = getStepDurationsMs(GUARDIAN_TRANSACTION_STEPS, {
      'signing-locally': 200,
      proving: 500,
      submitting: 900,
      'guardian-syncing': 1_200,
      complete: 1_400
    });
    expect(durations).toEqual([300, 400, 300, 200]);
  });

  // Both stamps can exist on one row: a proposal attempt that failed and
  // requeued into the direct path. The earlier stamp is the honest start.
  // The offline rotation's first step declares `signing-locally` and falls back to
  // `creating-proposal`, and the row always stamps the fallback FIRST — the failed
  // proposal against the dead operator is what sent it down this path. Timing from
  // the declared stage would drop that whole wait from the label.
  it('times the offline first step from the proposal attempt that preceded it', () => {
    const durations = getStepDurationsMs(DIRECT_SWITCH_TRANSACTION_STEPS, {
      'creating-proposal': 1_000,
      'signing-locally': 31_000,
      proving: 32_000,
      submitting: 33_000,
      'registering-guardian': 34_000,
      complete: 35_000
    });

    // 31s, not the 1s of local signing: the wait on the dead operator is the part
    // the user actually experienced.
    expect(durations[0]).toBe(31_000);
  });

  it('prefers the proposal stamp when a row carries both', () => {
    const durations = getStepDurationsMs(GUARDIAN_TRANSACTION_STEPS, {
      'creating-proposal': 100,
      'signing-locally': 400,
      proving: 500,
      submitting: 900,
      'guardian-syncing': 1_200,
      complete: 1_400
    });
    expect(durations[0]).toBe(400);
  });

  // The direct switch has no outgoing operator to sync with, so its post-commit
  // work stamps `registering-guardian` and never `guardian-syncing` — which left
  // the last step blank on exactly the path with the longest tail (up to eight
  // registration attempts with backoff).
  it('times the last guardian step from `registering-guardian` on the offline path', () => {
    const durations = getStepDurationsMs(DIRECT_SWITCH_TRANSACTION_STEPS, {
      'signing-locally': 200,
      proving: 500,
      submitting: 900,
      'registering-guardian': 1_200,
      complete: 2_000
    });
    expect(durations).toEqual([300, 400, 300, 800]);
  });

  // The Guardian sync is one quick call; the commit wait and relay after it are the delivery step's time (#1492).
  it("times a private send's Guardian sync up to its commit wait, and its delivery from there", () => {
    const durations = getStepDurationsMs(stepsForFlow(true, false, true), {
      'creating-proposal': 0,
      proving: 1_700,
      submitting: 2_300,
      'guardian-syncing': 2_600,
      'guardian-synced': 2_900,
      confirming: 2_950,
      delivering: 7_900,
      complete: 8_300
    });
    expect(durations).toEqual([1_700, 600, 300, 350, 5_350]);
  });

  // Execution is the wallet's own work, so it no longer reads as a slow Guardian (#2060).
  it.each([
    ['the coordinated set', GUARDIAN_TRANSACTION_STEPS, 'creating-proposal', 'guardian-syncing'],
    ['the private send set', stepsForFlow(true, false, true), 'creating-proposal', 'guardian-syncing'],
    ['the direct switch set', DIRECT_SWITCH_TRANSACTION_STEPS, 'signing-locally', 'registering-guardian']
  ] as const)('ends the first step at the execution in %s', (_label, steps, firstStage, lastStage) => {
    const durations = getStepDurationsMs(steps, {
      [firstStage]: 100,
      executing: 300,
      proving: 900,
      submitting: 1_500,
      [lastStage]: 1_800
    });

    expect(durations[0]).toBe(200);
    expect(durations[1]).toBe(1_200);
    expect(durations[2]).toBe(300);
  });

  it('opens the proof step at `proving` when the `executing` stamp was lost', () => {
    const durations = getStepDurationsMs(GUARDIAN_TRANSACTION_STEPS, {
      'creating-proposal': 100,
      proving: 900,
      submitting: 1_500,
      'guardian-syncing': 1_800,
      complete: 2_000
    });

    expect(durations).toEqual([800, 600, 300, 200]);
  });

  it('returns undefined for a step whose start or end stamp is missing (no fabricated value)', () => {
    // Missing `proving` → generating-proof has no start; missing nothing else.
    const durations = getStepDurationsMs(STANDARD_TRANSACTION_STEPS, { submitting: 3_000, complete: 3_500 });
    expect(durations).toEqual([undefined, 500]);
  });

  it('returns undefined rather than a negative duration when stamps are out of order', () => {
    const durations = getStepDurationsMs(STANDARD_TRANSACTION_STEPS, {
      proving: 5_000,
      submitting: 1_000,
      complete: 6_000
    });
    // generating-proof: submitting(1000) < proving(5000) → undefined; submitting: complete(6000) - submitting(1000).
    expect(durations).toEqual([undefined, 5_000]);
  });

  it('returns all undefined when there are no stamps', () => {
    expect(getStepDurationsMs(STANDARD_TRANSACTION_STEPS, undefined)).toEqual([undefined, undefined]);
  });
});

describe('getTransactionStepState', () => {
  it('marks every step complete on a clean finish', () => {
    expect(getTransactionStepState(0, 2, true, false)).toBe('complete');
    expect(getTransactionStepState(3, 2, true, false)).toBe('complete');
  });

  // On a failure the active step carries the cross; earlier steps stay done and
  // later ones never started.
  it('splits the rows around the failed step', () => {
    expect(getTransactionStepState(2, 2, true, true)).toBe('failed');
    expect(getTransactionStepState(1, 2, true, true)).toBe('complete');
    expect(getTransactionStepState(3, 2, true, true)).toBe('pending');
  });

  // A not-confirmed failure (#1250) may still land, so its frozen step waits rather than failing.
  it('leaves the frozen step pending when the failure is not confirmed', () => {
    expect(getTransactionStepState(2, 2, true, true, true)).toBe('pending');
    expect(getTransactionStepState(1, 2, true, true, true)).toBe('complete');
    expect(getTransactionStepState(0, 2, true, true, true)).toBe('complete');
    expect(getTransactionStepState(3, 2, true, true, true)).toBe('pending');
    expect(getTransactionStepState(2, 2, true, true)).toBe('failed');
  });

  it('tracks progress while the transaction is still running', () => {
    expect(getTransactionStepState(0, 1, false, false)).toBe('complete');
    expect(getTransactionStepState(1, 1, false, false)).toBe('active');
    expect(getTransactionStepState(2, 1, false, false)).toBe('pending');
  });
});

describe('getStageTitleKey', () => {
  it.each<[ITransactionStage, string]>([
    ['syncing', 'transactionStageSyncing'],
    ['creating-proposal', 'transactionStageCreatingProposal'],
    ['signing-proposal', 'transactionStageSigningProposal'],
    ['signing-locally', 'transactionStageSigningLocally'],
    ['proving', 'transactionStageProving'],
    ['submitting', 'transactionStageSubmitting'],
    ['guardian-syncing', 'transactionStageGuardianSyncing'],
    ['complete', 'transactionStageComplete'],
    ['confirming', 'transactionStageConfirming'],
    ['registering-guardian', 'transactionStageRegisteringGuardian'],
    ['delivering', 'transactionStageDelivering']
  ])('titles the %s stage', (stage, expected) => {
    expect(getStageTitleKey(stage)).toBe(expected);
  });

  it('falls back to the generic title with no stage', () => {
    expect(getStageTitleKey(undefined)).toBe('generatingTransaction');
  });

  // Stages with no title of their own (e.g. `sending`) fall through to a
  // per-transaction-type title instead.
  it.each<[ITransactionType | undefined, string]>([
    ['consume', 'transactionStageClaiming'],
    ['execute', 'transactionStageExecuting'],
    ['switch-guardian', 'transactionStageSwitching'],
    ['swap', 'transactionStageSwapping'],
    ['register-name', 'transactionStageRegisteringName'],
    ['send', 'transactionStageSending'],
    [undefined, 'transactionStageSending']
  ])('falls through to the %s type title', (type, expected) => {
    expect(getStageTitleKey('sending', type)).toBe(expected);
  });
});

describe('getStageDescriptionKey', () => {
  it.each<[ITransactionStage, string]>([
    ['syncing', 'transactionStageSyncingDescription'],
    ['creating-proposal', 'transactionStageCreatingProposalDescription'],
    ['signing-proposal', 'transactionStageSigningProposalDescription'],
    ['signing-locally', 'transactionStageSigningLocallyDescription'],
    ['executing', 'transactionStageExecutingDescription'],
    ['proving', 'transactionStageProvingDescription'],
    ['submitting', 'transactionStageSubmittingDescription'],
    ['guardian-syncing', 'transactionStageGuardianSyncingDescription'],
    ['complete', 'transactionStageCompleteDescription'],
    ['confirming', 'transactionStageConfirmingDescription'],
    ['registering-guardian', 'transactionStageRegisteringGuardianDescription'],
    ['delivering', 'transactionStageDeliveringDescription'],
    ['sending', 'transactionStageSendingDescription']
  ])('describes the %s stage', (stage, expected) => {
    expect(getStageDescriptionKey(stage)).toBe(expected);
  });

  it('falls back to the generic description with no stage', () => {
    expect(getStageDescriptionKey(undefined)).toBe('generatingTransactionDescription');
  });
});

describe('getProcessingTitleKey', () => {
  it.each<[ITransactionType | undefined, string]>([
    ['send', 'transactionTitleSend'],
    ['swap', 'transactionTitleSwap'],
    ['register-name', 'transactionTitleRegisterName'],
    ['consume', 'generatingTransaction'],
    [undefined, 'generatingTransaction']
  ])('titles the in-progress view for %s', (type, expected) => {
    expect(getProcessingTitleKey(type)).toBe(expected);
  });

  it.each([
    ['open', 'borrowSendingEth'],
    ['add', 'borrowSendingEth'],
    ['repay', 'borrowSendingRepayment']
  ])('titles the trip of a loan for its money (%s)', (kind, expected) => {
    const row: ITransaction = {
      ...new BridgedSendTransaction('account', 1n, '0x1111', 8453, 'epoch', 'faucet'),
      extraInputs: { provider: 'epoch', borrow: { loanId: 'account:0', operationId: 'operation', kind } }
    };
    expect(getProcessingTitleKey('bridged-send', row)).toBe(expected);
  });
});

describe('stepsForFlow', () => {
  it('keeps the operator-approval label for an ordinary guardian transaction', () => {
    expect(stepsForFlow(true)[0]?.labelKey).toBe('transactionStepGuardianApproved');
  });

  // "Guardian approved" on the offline rotation describes an approval that
  // provably did not happen: the path exists BECAUSE the outgoing operator is
  // unreachable, and the account's own hot and cold keys sign instead.
  it('relabels the first step when the row signed locally', () => {
    expect(stepsForFlow(true, true)[0]?.labelKey).toBe('transactionStepSignedLocally');
    expect(stepsForFlow(true, true).slice(1)).toEqual(GUARDIAN_TRANSACTION_STEPS.slice(1));
  });

  it('ignores the marker for a non-guardian account, which has no such step', () => {
    expect(stepsForFlow(false, true)).toEqual(STANDARD_TRANSACTION_STEPS);
  });

  it('gives a private send its delivery as a step after the Guardian sync (#1492)', () => {
    const steps = stepsForFlow(true, false, true);
    expect(steps.slice(0, 3)).toEqual(GUARDIAN_TRANSACTION_STEPS.slice(0, 3));
    expect(steps[3]).toEqual({
      id: 'syncing-guardian',
      labelKey: 'transactionStepSyncingGuardian',
      defaultLabel: 'Syncing with Guardian',
      startStage: 'guardian-syncing',
      activeStages: ['guardian-syncing']
    });
    expect(steps[4]).toEqual({
      id: 'delivering-note',
      labelKey: 'transactionStepDeliveringNote',
      defaultLabel: 'Delivering to recipient',
      startStage: 'confirming',
      activeStages: ['guardian-synced', 'confirming', 'delivering']
    });
  });

  // A rotation times its last step from the four-step set's `registering-guardian` fallback and shows its commit
  // wait there, so that set stays as it is for everything but a private send.
  it('keeps the four-step set for a public send, and a non-guardian account ignores the flag', () => {
    expect(stepsForFlow(true, false, false)).toBe(GUARDIAN_TRANSACTION_STEPS);
    expect(stepsForFlow(false, false, true)).toBe(STANDARD_TRANSACTION_STEPS);
  });
});

describe('waitsToDeliverNote', () => {
  it('is true for a send of a private note, in either note-type form', () => {
    expect(waitsToDeliverNote({ type: 'send', noteType: NoteTypeEnum.Private } as never)).toBe(true);
    expect(waitsToDeliverNote({ type: 'send', noteType: NoteType.Private } as never)).toBe(true);
  });

  // The pipeline relays for a send whose note metadata says private whatever the row's `noteType`, and for an
  // execute's private outputs; the delivery record and the stamps are what say so.
  it.each(['pending', 'relayed'])('is true for a row whose note delivery is %s', noteDelivery => {
    expect(waitsToDeliverNote({ type: 'send', noteType: NoteTypeEnum.Public, noteDelivery } as never)).toBe(true);
    expect(waitsToDeliverNote({ type: 'execute', noteDelivery } as never)).toBe(true);
  });

  // The delivery record is a best-effort write, so the stamps the commit wait and the relay leave count on their own.
  it('is true for a row stamped for the commit wait or the relay, with no delivery recorded', () => {
    expect(waitsToDeliverNote({ type: 'execute', stage: 'confirming' } as never)).toBe(true);
    expect(waitsToDeliverNote({ type: 'execute', stage: 'delivering' } as never)).toBe(true);
    expect(
      waitsToDeliverNote({ type: 'execute', stage: 'complete', stageTimestamps: { confirming: 1 } } as never)
    ).toBe(true);
    expect(waitsToDeliverNote({ type: 'send', stage: 'complete', stageTimestamps: { delivering: 1 } } as never)).toBe(
      true
    );
    // A relay that failed still waited and relayed.
    expect(
      waitsToDeliverNote({ type: 'execute', noteDelivery: 'undelivered', stageTimestamps: { confirming: 1 } } as never)
    ).toBe(true);
  });

  // These wait for their own commit at 'confirming' and relay nothing; their last step owns that wait.
  it.each(['switch-guardian', 'replace-hot-key', 'update-procedure-threshold'])(
    'is false for a %s row waiting for its commit',
    type => {
      expect(waitsToDeliverNote({ type, stage: 'confirming' } as never)).toBe(false);
      expect(waitsToDeliverNote({ type, stage: 'complete', stageTimestamps: { confirming: 1 } } as never)).toBe(false);
    }
  );

  it('is false for a row that waits for no relay', () => {
    expect(waitsToDeliverNote({ type: 'send', noteType: NoteTypeEnum.Public } as never)).toBe(false);
    expect(waitsToDeliverNote({ type: 'send' } as never)).toBe(false);
    expect(waitsToDeliverNote({ type: 'execute', stage: 'guardian-synced' } as never)).toBe(false);
    // Only a send's note type says it relays; a bridged send's note is not relayed.
    expect(waitsToDeliverNote({ type: 'bridged-send', noteType: NoteTypeEnum.Private } as never)).toBe(false);
    expect(waitsToDeliverNote(undefined)).toBe(false);
  });

  it('is false for an unreadable note type, without throwing', () => {
    const row = { type: 'send', noteType: 'bogus' } as never;
    expect(() => waitsToDeliverNote(row)).not.toThrow();
    expect(waitsToDeliverNote(row)).toBe(false);
  });

  // Notes that could not be made relayable are recorded undelivered with no wait and no relay.
  it('is false for a row recorded undelivered that never waited or relayed', () => {
    expect(waitsToDeliverNote({ type: 'execute', noteDelivery: 'undelivered' } as never)).toBe(false);
  });
});

describe('isDirectGuardianSwitch', () => {
  it('is true only for a switch-guardian row carrying the direct marker', () => {
    expect(isDirectGuardianSwitch(undefined)).toBe(false);
    expect(isDirectGuardianSwitch({ type: 'switch-guardian', extraInputs: { switchedDirectly: true } } as never)).toBe(
      true
    );
    expect(isDirectGuardianSwitch({ type: 'switch-guardian', extraInputs: {} } as never)).toBe(false);
    expect(isDirectGuardianSwitch({ type: 'send', extraInputs: { switchedDirectly: true } } as never)).toBe(false);
  });

  // The marker write is deliberately non-fatal, so a dexie failure leaves the row
  // WITHOUT it while the `signing-locally` stage — a separate write — still lands.
  // Reading only the marker then labelled a direct rotation with the coordinated
  // step "Guardian approved" underneath a title reading "Signing locally".
  it('is true from the signing-locally stage when the marker write was lost', () => {
    expect(isDirectGuardianSwitch({ type: 'switch-guardian', stage: 'signing-locally' } as never)).toBe(true);
    // And it keeps holding once the row moves past that stage.
    expect(
      isDirectGuardianSwitch({
        type: 'switch-guardian',
        stage: 'proving',
        stageTimestamps: { 'signing-locally': 1 }
      } as never)
    ).toBe(true);
    // A coordinated switch never stamps it, so it stays false.
    expect(
      isDirectGuardianSwitch({
        type: 'switch-guardian',
        stage: 'proving',
        stageTimestamps: { 'signing-proposal': 1 }
      } as never)
    ).toBe(false);
  });
});

describe('isUnconfirmedGuardianSwitch', () => {
  // The flag is only ever written by the completion handler, so it exists on
  // Completed rows alone - the verdict this wrapper consults keys on that.
  const completed = ITransactionStatus.Completed;
  it('is true only for a completed switch-guardian row whose commit was never confirmed', () => {
    expect(isUnconfirmedGuardianSwitch(undefined)).toBe(false);
    expect(
      isUnconfirmedGuardianSwitch({
        type: 'switch-guardian',
        status: completed,
        extraInputs: { commitUnconfirmed: true }
      } as never)
    ).toBe(true);
    // A row written before the flag existed, and a row that DID confirm, are
    // the same answer: nothing to qualify.
    expect(isUnconfirmedGuardianSwitch({ type: 'switch-guardian', status: completed, extraInputs: {} } as never)).toBe(
      false
    );
    expect(
      isUnconfirmedGuardianSwitch({
        type: 'switch-guardian',
        status: completed,
        extraInputs: { commitUnconfirmed: false }
      } as never)
    ).toBe(false);
    // Strict `=== true`, so a truthy non-boolean from a hand-edited row does
    // not silently qualify a confirmed rotation.
    expect(
      isUnconfirmedGuardianSwitch({
        type: 'switch-guardian',
        status: completed,
        extraInputs: { commitUnconfirmed: 'yes' }
      } as never)
    ).toBe(false);
    // The flag is meaningless on any other type; no other flow sets it.
    expect(
      isUnconfirmedGuardianSwitch({
        type: 'send',
        status: completed,
        extraInputs: { commitUnconfirmed: true }
      } as never)
    ).toBe(false);
    // An in-flight or failed row never qualifies, whatever its extraInputs
    // claim - the verdict speaks only about completed rotations.
    expect(
      isUnconfirmedGuardianSwitch({ type: 'switch-guardian', extraInputs: { commitUnconfirmed: true } } as never)
    ).toBe(false);
    expect(
      isUnconfirmedGuardianSwitch({
        type: 'switch-guardian',
        status: ITransactionStatus.Failed,
        extraInputs: { commitUnconfirmed: true }
      } as never)
    ).toBe(false);
  });
});

describe('NEAR Intents delivery', () => {
  const tracking = (phase: IOneClickPhase, extra: Partial<IOneClickTrackingData> = {}): IOneClickTrackingData => ({
    direction: 'miden-to-evm',
    request: {
      amount: '20000000',
      originAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'USDC', decimals: 6, faucetId: '0xfaucet' },
      destinationAsset: { assetId: 'sol-usdc', blockchain: 'sol', symbol: 'USDC', decimals: 6 },
      refundTo: 'mm1refund',
      recipient: 'SoLaNa',
      deadline: '2026-11-11T00:05:00.000Z',
      slippageTolerance: 100
    },
    quote: {
      correlationId: 'correlation',
      timestamp: '2026-11-11T00:00:00.000Z',
      signature: 'signed',
      quoteRequest: {
        dry: false,
        swapType: 'EXACT_INPUT',
        slippageTolerance: 100,
        originAsset: 'miden-usdc',
        depositType: 'ORIGIN_CHAIN',
        destinationAsset: 'sol-usdc',
        amount: '20000000',
        refundTo: 'mm1refund',
        refundType: 'ORIGIN_CHAIN',
        recipient: 'SoLaNa',
        recipientType: 'DESTINATION_CHAIN',
        deadline: '2026-11-11T00:05:00.000Z'
      },
      quote: {
        amountIn: '20000000',
        amountInFormatted: '20',
        amountInUsd: '20',
        minAmountIn: '20000000',
        amountOut: '19650000',
        amountOutFormatted: '19.65',
        amountOutUsd: '19.65',
        minAmountOut: '19400000',
        timeEstimate: 22
      }
    },
    config: {
      serviceUrl: 'https://one-click.example',
      midenAssets: [],
      chains: [{ id: 'sol', name: 'Solana', addressKind: 'solana', tokens: [] }]
    },
    network: 'mainnet',
    accountId: 'mm1refund',
    accountAddress: 'mm1refund',
    originAsset: { assetId: 'miden-usdc', blockchain: 'miden', symbol: 'USDC', decimals: 6, faucetId: '0xfaucet' },
    destinationAsset: { assetId: 'sol-usdc', blockchain: 'sol', symbol: 'USDC', decimals: 6 },
    faucetId: '0xfaucet',
    amount: '20000000',
    phase,
    ...extra
  });
  const sendRow = (oneClick: IOneClickTrackingData): SendTransaction => {
    const row = new SendTransaction('mm1refund', 20_000_000n, 'mm1deposit', '0xfaucet', NoteTypeEnum.Public);
    row.extraInputs = { oneClick };
    return row;
  };

  it('reads the tracking of a send from Miden only', () => {
    const outbound = tracking('processing');
    expect(nearIntentsSendTracking(sendRow(outbound))).toBe(outbound);
    expect(nearIntentsSendTracking(sendRow(tracking('processing', { direction: 'evm-to-miden' })))).toBeUndefined();
    expect(nearIntentsSendTracking(undefined)).toBeUndefined();
    const restored: ITransaction = { ...sendRow(outbound), restoredFromBackup: true };
    expect(nearIntentsSendTracking(restored)).toBeUndefined();
  });

  it('reads the tracking of a bridged-send row only when its provider is NEAR Intents', () => {
    const outbound = tracking('processing');
    const bridged: ITransaction = {
      ...sendRow(outbound),
      type: 'bridged-send',
      extraInputs: { provider: 'near-intents', destinationAddress: 'SoLaNa', oneClick: outbound }
    };
    expect(nearIntentsSendTracking(bridged)).toBe(outbound);
    const epoch: ITransaction = { ...bridged, extraInputs: { provider: 'epoch', oneClick: outbound } };
    expect(nearIntentsSendTracking(epoch)).toBeUndefined();
    const consume: ITransaction = { ...bridged, type: 'consume' };
    expect(nearIntentsSendTracking(consume)).toBeUndefined();
  });

  it('titles a NEAR Intents bridged-send row as a payment', () => {
    const bridged: ITransaction = {
      ...sendRow(tracking('processing')),
      type: 'bridged-send',
      extraInputs: { provider: 'near-intents', oneClick: tracking('processing') }
    };
    expect(getProcessingTitleKey('bridged-send', bridged)).toBe('transactionTitleSend');
    // Another bridge keeps the generic title.
    const epoch: ITransaction = { ...bridged, extraInputs: { provider: 'epoch' } };
    expect(getProcessingTitleKey('bridged-send', epoch)).toBe('generatingTransaction');
  });

  it('titles a NEAR Intents send row that an older build stored as a payment', () => {
    const legacy = sendRow(tracking('processing'));
    const plainSend = new SendTransaction('mm1refund', 20_000_000n, 'mm1dest', '0xfaucet', NoteTypeEnum.Public);
    expect(getProcessingTitleKey(undefined, legacy)).toBe('transactionTitleSend');
    expect(getProcessingTitleKey(undefined, plainSend)).toBe('generatingTransaction');
  });

  it.each<[boolean, boolean, boolean, string]>([
    [false, false, false, 'active'],
    [true, false, false, 'complete'],
    [true, true, false, 'failed'],
    [true, true, true, 'pending']
  ])('reads the send step as complete=%s errors=%s unconfirmed=%s: %s', (complete, errors, unconfirmed, state) => {
    expect(getNearIntentsSendStepState(complete, errors, unconfirmed)).toBe(state);
  });

  it('reads the sent side from the row quote and its Miden asset, rounded', () => {
    const ether = tracking('processing', {
      originAsset: { assetId: 'miden-eth', blockchain: 'miden', symbol: 'ETH', decimals: 18, faucetId: '0xfaucet' },
      quote: {
        ...tracking('processing').quote,
        quote: { ...tracking('processing').quote.quote, amountIn: '962490256881558' }
      }
    });
    expect(nearIntentsSentText(ether)).toBe('0.000962 ETH');
    expect(nearIntentsQuotedText(ether)).toBe('19.65 USDC');
    expect(nearIntentsMinimumText(ether)).toBe('19.4 USDC');
    expect(nearIntentsDeliveredText(ether)).toBeUndefined();
  });

  it.each<[IOneClickPhase, string]>([
    ['depositing', 'pending'],
    ['known-deposit-tx', 'pending'],
    ['pending-deposit', 'pending'],
    ['processing', 'pending'],
    ['incomplete-deposit', 'pending'],
    ['arriving', 'delivered'],
    ['delivered', 'delivered'],
    ['refunded', 'failed'],
    ['failed', 'failed'],
    ['expired', 'failed']
  ])('reads the phase %s as %s', (phase, outcome) => {
    expect(nearIntentsDeliveryOutcome(phase)).toBe(outcome);
  });

  it('names the failure of each terminal phase', () => {
    expect(nearIntentsDeliveryFailureKeys('refunded').title).toBe('nearIntentsSendRefundedTitle');
    expect(nearIntentsDeliveryFailureKeys('expired').title).toBe('nearIntentsSendExpiredTitle');
    expect(nearIntentsDeliveryFailureKeys('failed').title).toBe('nearIntentsSendFailedTitle');
  });

  it('gives the reason, the delivered output and the destination name from the row', () => {
    const delivered = tracking('delivered', {
      statusResponse: {
        correlationId: 'correlation',
        quoteResponse: tracking('delivered').quote,
        status: 'SUCCESS',
        updatedAt: '2026-11-11T00:01:00.000Z',
        swapDetails: {
          intentHashes: [],
          nearTxHashes: [],
          amountOut: '19700000',
          refundReason: 'slippage',
          originChainTxHashes: [],
          destinationChainTxHashes: []
        }
      }
    });
    expect(nearIntentsOutputText(delivered)).toBe('19.7 USDC');
    expect(nearIntentsOutputText(tracking('processing'))).toBe('19.65 USDC');
    expect(nearIntentsDeliveryReason(delivered)).toBe('slippage');
    expect(nearIntentsDeliveryReason(tracking('failed', { error: 'The 1Click swap failed.' }))).toBe(
      'The 1Click swap failed.'
    );
    expect(nearIntentsDestinationName(delivered)).toBe('Solana');
    const bitcoin = tracking('processing', { destinationAsset: { ...delivered.destinationAsset, blockchain: 'btc' } });
    expect(nearIntentsDestinationName(bitcoin)).toBe('btc');
  });

  describe('market deposit helpers', () => {
    const marketDepositPayload = {
      venue: 'perps' as const,
      transferId: 'perps-ni-1',
      burnerIndex: 0,
      burnerAddress: '0x1111111111111111111111111111111111111111',
      rail: 'near-intents' as const,
      amountUsd: '50',
      expectedNetUsd: '49.75',
      returnPath: '/perps/market/BTC'
    };

    const marketTx = (overrides: Partial<ITransaction> = {}): ITransaction =>
      ({
        ...sendRow(tracking('processing')),
        type: 'bridged-send',
        extraInputs: {
          provider: 'near-intents',
          destinationAddress: 'SoLaNa',
          oneClick: tracking('processing'),
          marketDeposit: marketDepositPayload
        },
        ...overrides
      }) as ITransaction;

    it('extracts valid marketDeposit metadata, ignores restored rows, and validates required fields', () => {
      expect(marketDepositOf(marketTx())).toEqual(marketDepositPayload);
      expect(marketDepositOf(marketTx({ restoredFromBackup: true }))).toBeUndefined();
      expect(marketDepositOf(marketTx({ type: 'send' }))).toBeUndefined();
      expect(
        marketDepositOf(
          marketTx({
            extraInputs: { marketDeposit: { ...marketDepositPayload, burnerIndex: -1 } }
          })
        )
      ).toBeUndefined();
      expect(
        marketDepositOf(
          marketTx({
            extraInputs: { marketDeposit: { ...marketDepositPayload, venue: 'spot' } }
          })
        )
      ).toBeUndefined();
    });

    it('resolves safe venue return paths and blocks deposit self-redirects, cross-venue paths, and injection', () => {
      expect(resolveMarketDepositReturnPath({ venue: 'perps' })).toBe('/perps');
      expect(resolveMarketDepositReturnPath({ venue: 'predictions' })).toBe('/predictions');
      expect(resolveMarketDepositReturnPath({ venue: 'perps', returnPath: '/perps/market/BTC' })).toBe(
        '/perps/market/BTC'
      );
      expect(resolveMarketDepositReturnPath({ venue: 'perps', returnPath: '/perps/deposit' })).toBe('/perps');
      expect(resolveMarketDepositReturnPath({ venue: 'perps', returnPath: '/predictions/event/1' })).toBe('/perps');
      expect(resolveMarketDepositReturnPath({ venue: 'predictions', returnPath: '/predictions?foo=bar' })).toBe(
        '/predictions'
      );
      expect(resolveMarketDepositReturnPath({ venue: 'predictions', returnPath: 'https://evil.invalid/perps' })).toBe(
        '/predictions'
      );
    });

    it('prefers Perps and Predictions deposit titles over generic NEAR Intents send titles', () => {
      expect(getProcessingTitleKey('bridged-send', marketTx())).toBe('transactionTitlePerpsDeposit');
      expect(
        getProcessingTitleKey(
          'bridged-send',
          marketTx({
            extraInputs: {
              provider: 'usdcx',
              oneClick: tracking('processing'),
              marketDeposit: { ...marketDepositPayload, venue: 'predictions', rail: 'usdcx-cctp' }
            }
          })
        )
      ).toBe('transactionTitlePredictionsDeposit');
    });

    it('computes Bridging and Crediting step states across Miden, bridge, HyperCore, and snapshot sync phases', () => {
      expect(getMarketDepositStepStates(ITransactionStatus.GeneratingTransaction, undefined, false)).toEqual({
        bridgingState: 'pending',
        creditingState: 'pending'
      });
      expect(getMarketDepositStepStates(ITransactionStatus.Completed, undefined, false)).toEqual({
        bridgingState: 'active',
        creditingState: 'pending'
      });
      expect(getMarketDepositStepStates(ITransactionStatus.Completed, undefined, true)).toEqual({
        bridgingState: 'complete',
        creditingState: 'complete'
      });
      expect(
        getMarketDepositStepStates(ITransactionStatus.Completed, { status: 'settling' }, false, 'processing')
      ).toEqual({
        bridgingState: 'active',
        creditingState: 'pending'
      });
      expect(
        getMarketDepositStepStates(
          ITransactionStatus.Completed,
          { status: 'settling', substage: 'awaiting-hypercore-credit' },
          false
        )
      ).toEqual({
        bridgingState: 'complete',
        creditingState: 'active'
      });
      expect(
        getMarketDepositStepStates(
          ITransactionStatus.Completed,
          { status: 'settling', substage: 'awaiting-hypercore-sweep' },
          false
        )
      ).toEqual({
        bridgingState: 'complete',
        creditingState: 'active'
      });
      expect(getMarketDepositStepStates(ITransactionStatus.Completed, { status: 'completed' }, false)).toEqual({
        bridgingState: 'complete',
        creditingState: 'active'
      });
      expect(getMarketDepositStepStates(ITransactionStatus.Completed, { status: 'completed' }, true)).toEqual({
        bridgingState: 'complete',
        creditingState: 'complete'
      });
      expect(getMarketDepositStepStates(ITransactionStatus.Completed, { status: 'restored' }, false)).toEqual({
        bridgingState: 'complete',
        creditingState: 'active'
      });
      expect(getMarketDepositStepStates(ITransactionStatus.Completed, { status: 'restored' }, true)).toEqual({
        bridgingState: 'complete',
        creditingState: 'complete'
      });
      expect(getMarketDepositStepStates(ITransactionStatus.Completed, { status: 'failed' }, false)).toEqual({
        bridgingState: 'failed',
        creditingState: 'pending'
      });
      expect(
        getMarketDepositStepStates(
          ITransactionStatus.Completed,
          { status: 'refunded', substage: 'awaiting-hypercore-credit' },
          false
        )
      ).toEqual({
        bridgingState: 'complete',
        creditingState: 'failed'
      });
    });

    it('formats exact market-deposit USDCx summary pill text with active locale separators', () => {
      jest
        .mocked(getNumberSymbols)
        .mockReturnValue({ decimal: '.', group: ',' } as ReturnType<typeof getNumberSymbols>);
      expect(formatMarketDepositUsdcx('1000.5')).toBe('1,000.5 USDCx');

      jest
        .mocked(getNumberSymbols)
        .mockReturnValue({ decimal: ',', group: '.' } as ReturnType<typeof getNumberSymbols>);
      expect(formatMarketDepositUsdcx('1000.5')).toBe('1.000,5 USDCx');
    });
  });

  describe('getFailedStepLabelKey', () => {
    it.each([
      [
        'verifying window on PROOF_FRESHNESS_UNKNOWN_ERROR',
        'generating-proof',
        'proving',
        PROOF_FRESHNESS_UNKNOWN_ERROR,
        undefined,
        undefined,
        'transactionStepVerifyingWindow'
      ],
      [
        'verifying window on STALE_PROOF_ERROR',
        'generating-proof',
        'sending',
        STALE_PROOF_ERROR,
        undefined,
        undefined,
        'transactionStepVerifyingWindow'
      ],
      [
        'verifying window on OneClickDeadlineError message at proving',
        'generating-proof',
        'proving',
        ONE_CLICK_EXPIRED_ERROR,
        undefined,
        undefined,
        'transactionStepVerifyingWindow'
      ],
      [
        'verifying window on OneClickDeadlineError message at sending',
        'generating-proof',
        'sending',
        ONE_CLICK_EXPIRED_ERROR,
        undefined,
        undefined,
        'transactionStepVerifyingWindow'
      ],
      [
        'verifying window on OneClickDeadlineError via rawError at proving',
        'generating-proof',
        'proving',
        'generic error',
        undefined,
        `OneClickDeadlineError: ${ONE_CLICK_EXPIRED_ERROR}`,
        'transactionStepVerifyingWindow'
      ],
      [
        'verifying window on OneClickDeadlineError via rawError at sending',
        'generating-proof',
        'sending',
        'generic error',
        undefined,
        `OneClickDeadlineError: ${ONE_CLICK_EXPIRED_ERROR}`,
        'transactionStepVerifyingWindow'
      ],
      [
        'verifying window on ProposalFeeUnknownError via rawError',
        'generating-proof',
        'proving',
        'generic error',
        undefined,
        'ProposalFeeUnknownError: The chain fee is not known yet, so this transaction was not signed.',
        'transactionStepVerifyingWindow'
      ],
      [
        'verifying window on IgnoredInputNotesFeeUnknownError via rawError',
        'generating-proof',
        'proving',
        'generic error',
        undefined,
        'IgnoredInputNotesFeeUnknownError: The chain fee is not known yet, so this transaction was not proposed.',
        'transactionStepVerifyingWindow'
      ],
      [
        'verifying window on chainFeeUnknown display copy',
        'generating-proof',
        'sending',
        getMessage('chainFeeUnknown'),
        undefined,
        undefined,
        'transactionStepVerifyingWindow'
      ],
      [
        'submitting stage on SUBMIT_CROSSING_UNRECORDED_ERROR at proving',
        'generating-proof',
        'proving',
        SUBMIT_CROSSING_UNRECORDED_ERROR,
        undefined,
        undefined,
        'transactionStageSubmitting'
      ],
      [
        'submitting stage on SUBMIT_CROSSING_UNRECORDED_ERROR at sending',
        'generating-proof',
        'sending',
        SUBMIT_CROSSING_UNRECORDED_ERROR,
        undefined,
        undefined,
        'transactionStageSubmitting'
      ],
      [
        'syncing stage',
        'generating-proof',
        'syncing',
        'network error',
        undefined,
        undefined,
        'transactionStageSyncing'
      ],
      [
        'executing stage',
        'generating-proof',
        'executing',
        'kernel error',
        undefined,
        undefined,
        'transactionStageExecuting'
      ],
      [
        'sending stage with non-prover error',
        'generating-proof',
        'sending',
        'node unavailable',
        undefined,
        undefined,
        'transactionStageSending'
      ],
      [
        'sending stage with consume type',
        'generating-proof',
        'sending',
        'node unavailable',
        'consume',
        undefined,
        'transactionStageClaiming'
      ],
      [
        'sending stage with swap type',
        'generating-proof',
        'sending',
        'node unavailable',
        'swap',
        undefined,
        'transactionStageSwapping'
      ],
      [
        'sending stage with remote prover failure keeps default',
        'generating-proof',
        'sending',
        REMOTE_PROVER_FAILED_ERROR,
        undefined,
        undefined,
        undefined
      ],
      [
        'sending stage with remote prover timeout keeps default',
        'generating-proof',
        'sending',
        REMOTE_PROVER_TIMEOUT_ERROR,
        undefined,
        undefined,
        undefined
      ],
      [
        'sending stage with local prover failure keeps default',
        'generating-proof',
        'sending',
        LOCAL_PROVER_FAILED_ERROR,
        undefined,
        undefined,
        undefined
      ],
      [
        'sending stage with procedure mismatch keeps default',
        'generating-proof',
        'sending',
        PROVER_PROCEDURE_MISMATCH_ERROR,
        undefined,
        undefined,
        undefined
      ],
      [
        'proving stage with vault shortfall labels executing',
        'generating-proof',
        'proving',
        TRANSACTION_VAULT_SHORTFALL_ERROR,
        undefined,
        undefined,
        'transactionStageExecuting'
      ],
      [
        'proving stage with claim vault shortfall labels executing',
        'generating-proof',
        'proving',
        CLAIM_VAULT_SHORTFALL_ERROR,
        undefined,
        undefined,
        'transactionStageExecuting'
      ],
      [
        'proving stage with fee conversion info missing labels executing',
        'generating-proof',
        'proving',
        TRANSACTION_FEE_CONVERSION_INFO_MISSING_ERROR,
        undefined,
        undefined,
        'transactionStageExecuting'
      ],
      [
        'proving stage with fee commitment mismatch labels executing',
        'generating-proof',
        'proving',
        TRANSACTION_FEE_COMMITMENT_MISMATCH_ERROR,
        undefined,
        undefined,
        'transactionStageExecuting'
      ],
      [
        'sending stage with vault shortfall labels executing',
        'generating-proof',
        'sending',
        TRANSACTION_VAULT_SHORTFALL_ERROR,
        undefined,
        undefined,
        'transactionStageExecuting'
      ],
      [
        'sending stage with claim vault shortfall labels executing',
        'generating-proof',
        'sending',
        CLAIM_VAULT_SHORTFALL_ERROR,
        undefined,
        undefined,
        'transactionStageExecuting'
      ],
      [
        'sending stage with fee conversion info missing labels executing',
        'generating-proof',
        'sending',
        TRANSACTION_FEE_CONVERSION_INFO_MISSING_ERROR,
        undefined,
        undefined,
        'transactionStageExecuting'
      ],
      [
        'sending stage with fee commitment mismatch labels executing',
        'generating-proof',
        'sending',
        TRANSACTION_FEE_COMMITMENT_MISMATCH_ERROR,
        undefined,
        undefined,
        'transactionStageExecuting'
      ],
      [
        'proving stage with remote prover error keeps default',
        'generating-proof',
        'proving',
        REMOTE_PROVER_FAILED_ERROR,
        undefined,
        undefined,
        undefined
      ],
      [
        'proving stage with no error keeps default',
        'generating-proof',
        'proving',
        undefined,
        undefined,
        undefined,
        undefined
      ],
      [
        'other step id keeps default',
        'submitting',
        'proving',
        PROOF_FRESHNESS_UNKNOWN_ERROR,
        undefined,
        undefined,
        undefined
      ]
    ] as const)('%s', (_label, stepId, stage, error, type, rawError, expected) => {
      expect(getFailedStepLabelKey(stepId, stage, error, type, rawError)).toBe(expected);
    });
  });
});
