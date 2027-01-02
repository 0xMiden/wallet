import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  STARTUP_ELIGIBILITY_STAGES,
  STARTUP_ELIGIBILITY_REASONS,
  STARTUP_ELIGIBILITY_RETRIES
} from 'lib/remote-config/geo';
import { BOUNDED_JSON_FAILURES } from 'lib/remote-json';
import {
  REOWN_NATIVE_ORIGINS,
  REOWN_WALLET_RESPONSE_CODES,
  REOWN_REQUEST_AGES,
  REOWN_PUBLICATIONS,
  REOWN_BACKGROUND_ANSWERS
} from 'lib/walletconnect/native-request-failure';

import {
  BRIDGE_RECEIVE_FAILURE_ORIGINS,
  BRIDGE_RECEIVE_REQUEST_CLIENTS,
  BRIDGE_RELAY_ERRORS,
  BRIDGE_SOURCE_NETWORKS,
  BRIDGE_SOURCE_ROUTES,
  EPOCH_EXECUTE_PHASES,
  EPOCH_EXECUTE_TRANSPORT_ERRORS,
  EPOCH_SOLVE_REVERT_FAMILIES,
  EPOCH_SOLVE_SUBSTEPS,
  REOWN_ABSENCE_REASONS,
  BRIDGE_TIMEOUT_CCTP_FORWARDED,
  BRIDGE_TIMEOUT_CCTP_FORWARD_STATES,
  BRIDGE_TIMEOUT_CCTP_PROOFS,
  BRIDGE_TIMEOUT_CCTP_REOPENED,
  BRIDGE_TIMEOUT_CUTOFF_BASES,
  BRIDGE_TIMEOUT_MINT_CLAIMS,
  BRIDGE_TIMEOUT_PHASES,
  BRIDGE_TIMEOUT_PRESENCE,
  BRIDGE_TIMEOUT_YES_NO
} from './bridge-receive-failure';
import {
  CLAIM_ELSEWHERE_EXITS,
  CLAIM_ELSEWHERE_HISTORY_STATES,
  CLAIM_ELSEWHERE_NOTE_STATES,
  SWAP_SETTLE_KINDS
} from './claim-elsewhere-diagnostics';
import {
  BACKGROUND_AGES,
  COMPLETION_GUARDS,
  COMPLETION_STEPS,
  CONFIRMATION_HANDLER_STATES,
  CONFIRMATION_REGISTRY_STATES,
  CONFIRMATION_REQUEST_SHAPES,
  CONSUME_VERDICTS,
  EARN_ACTIONS,
  GUARDIAN_SIGNER_IN_SET,
  GUARDIAN_SIGNING_KEYS,
  HOT_KEY_ROTATION_PENDING,
  PAGE_NAVIGATIONS,
  PAGE_VISIBILITY,
  PROPOSAL_GUARDS,
  PROPOSAL_EFFECT_REFUSAL_REASONS,
  PROPOSAL_SERVICE_LOAD_PHASES,
  PROPOSAL_STEPS,
  SECURITY_CHANGE_ACTIONS,
  SERVICE_ACCOUNT_READ_OUTCOMES,
  SPENT_ELSEWHERE_ACTORS,
  STORAGE_OPERATIONS,
  STORAGE_OWNERS
} from './crash-diagnostics';
import {
  DIAGNOSTIC_DURATIONS,
  DIAGNOSTIC_END_OUTCOMES,
  DIAGNOSTIC_LOG_EVENTS,
  DIAGNOSTIC_OPERATIONS,
  DIAGNOSTIC_STEP_OUTCOMES,
  DIAGNOSTIC_STEPS
} from './diagnostic-log-contract';
import {
  EARN_SETTLEMENT_ERROR_CLASSES,
  EARN_SETTLEMENT_FROM_PHASES,
  EARN_SETTLEMENT_STEPS,
  EARN_SETTLEMENT_SUBMISSION_STATES
} from './earn-settlement-diagnostics';
import {
  HOT_KEY_HARDWARE_CLASSES,
  HOT_KEY_KEYSTORE_TRANSIENTS,
  HOT_KEY_OP_STAGES,
  HOT_KEY_WRAP_FORMATS
} from './hot-key-diagnostics';
import {
  KERNEL_PROGRAM_EVENTS,
  KERNEL_PROGRAM_SUBCAUSES,
  KERNEL_PROGRAM_TEXT_SHAPES,
  KERNEL_PROGRAM_UNKNOWN_REASONS
} from './kernel-program-diagnostics';
import {
  OFFSCREEN_DEADLINE_KILLERS,
  OFFSCREEN_DEADLINE_OWNERS,
  OFFSCREEN_DEADLINE_TIMERS,
  OFFSCREEN_TRANSPORT_CALL_SITES,
  OFFSCREEN_TRANSPORT_ERROR_KINDS,
  OFFSCREEN_TRANSPORT_MESSAGE_SHAPES,
  TIMEOUT_ORIGINS
} from './offscreen-deadline-diagnostics';
import {
  OFFSCREEN_GUARDIAN_ERROR_CLASSES,
  OFFSCREEN_GUARDIAN_PASSES,
  OFFSCREEN_GUARDIAN_SIGN_REASONS,
  OFFSCREEN_GUARDIAN_SUBMIT_GATE_REASONS,
  OFFSCREEN_GUARDIAN_SUBSTEPS
} from './offscreen-guardian-diagnostics';
import {
  PROOF_FRESHNESS_ATTEMPTS,
  PROOF_FRESHNESS_ELAPSED_BUCKETS,
  PROOF_FRESHNESS_ERROR_CLASSES,
  PROOF_FRESHNESS_FIRST_ERROR_CLASSES,
  PROOF_FRESHNESS_PHASES,
  PROOF_FRESHNESS_REASONS,
  PROOF_FRESHNESS_REEXECUTIONS,
  PROOF_FRESHNESS_TIMEOUT_PATHS,
  PROOF_FRESHNESS_UNSETTLED_TIP_READS,
  STALE_PROOF_DOMINANT_LEGS,
  STALE_PROOF_FALLBACK_REASONS,
  STALE_PROOF_PACES,
  STALE_PROOF_PASS_PROVERS,
  STALE_PROOF_PHASES,
  STALE_PROOF_PRIOR_PHASES,
  STALE_PROOF_REASONS,
  STALE_PROOF_REEXECUTIONS
} from './proof-freshness-diagnostics';
import { PROOF_WAIT_AVAILABILITIES } from './proof-wait-availability-diagnostics';
import {
  PROPOSAL_CREATE_APIS,
  PROPOSAL_CREATE_NOTE_VERIFY_REASONS,
  PROPOSAL_CREATE_WIRE_FAMILIES
} from './proposal-create-diagnostics';
import { PURCHASE_BUILD_REASONS } from './purchase-build-diagnostics';
import {
  REAP_AGE_BUCKETS,
  REAP_FURTHEST_STAGES,
  REAP_GUARDIAN_CANDIDATES,
  REAP_MAY_HAVE_SUBMITTED,
  REAP_START_RELATIONS,
  REAP_TRIGGERS
} from './reap-start-diagnostics';
import {
  RELAY_CONNECTIVITY,
  RELAY_FAILURE_BUCKETS,
  RELAY_SERVICE,
  RELAY_SURFACES,
  RELAY_TRIGGERS,
  RELAY_VISIBILITY
} from './relay-diagnostics';
import {
  CHAIN_SYNC_TIMEOUT_OWNERS,
  SIGNING_STEP_WAIT_BUCKETS,
  SIGNING_TIMEOUT_SOURCES,
  TIP_PREPARATION_SUBSTEPS,
  TIP_PREPARATION_TIMEOUT_SOURCES
} from './signing-timeout-diagnostics';
import {
  ACCOUNT_COMMITMENT_RELATIONS,
  CONCURRENT_ACTIVE_TX_STATES,
  PREFLIGHT_SYNC_ERROR_CLASSES,
  RECENT_STATE_CONFLICT_STATES,
  STATE_CONFLICT_KINDS
} from './state-conflict-diagnostics';
import {
  WALLET_STORAGE_FAILURE_KINDS,
  WALLET_STORAGE_FAILURE_PHASES,
  WALLET_STORAGE_FAILURE_REASONS,
  WALLET_STORAGE_FAILURE_SITES,
  WALLET_STORAGE_GENERATION_MISMATCH_KINDS,
  WALLET_STORAGE_RECOVERY_CAUSES,
  WALLET_STORAGE_RECOVERY_JOURNAL_STEPS,
  WALLET_STORAGE_RECOVERY_STAGES
} from './storage-recovery-contract';
import {
  APPROVAL_EXPIRED_REEXECUTIONS,
  BACKPRESSURE_REASONS,
  CANDIDATE_ABANDON_OUTCOMES,
  DEFERRAL_COUNT_BUCKETS,
  HEAD_OF_LINE_AGE_BUCKETS,
  HEAD_OF_LINE_STAGES,
  HEAD_OF_LINE_STATUSES,
  HEAD_OF_LINE_TYPES,
  PRE_SUBMIT_DOMINANT_PHASES,
  PRE_SUBMIT_ELAPSED_BUCKETS,
  PROOF_WINDOW_BUCKETS,
  QUEUE_HIDDEN_BUCKETS,
  QUEUE_LOOP_IDLE_REASONS,
  SUBMIT_HIDDEN_ANSWERS,
  SUBMIT_LEG_BUCKETS
} from './terminal-report-diagnostics';
import { EXECUTION_ROUTES, AUTH_OBSERVATIONS, AUTH_ARG_PRESENCE } from './transaction-execution-diagnostics';
import { SUBMIT_ENDPOINTS, SUBMIT_GRPC_STATUSES } from './transaction-failure';
import {
  FEATURE_UNAVAILABLE_FEATURES,
  FEATURE_UNAVAILABLE_REASONS,
  CONFIRM_APPROVAL_FAILURE_ORIGINS,
  EARN_DEPOSIT_SUBMIT_ORIGINS,
  SWAP_SUBMIT_FAILURE_ORIGINS,
  FAUCET_FAILURE_PHASES,
  SUBMISSION_FEEDBACK_BRANCHES,
  PENDING_RETRY_REASONS,
  RECIPIENT_VALIDATION_STAGES,
  TOKEN_SCALE_PRODUCERS,
  INVALID_AMOUNT_PRODUCERS,
  BACKUP_EXPORT_FAILURE_STAGES,
  BACKUP_NETWORK_FAILURE_STAGES,
  GUARDIAN_OUTAGE_REASONS,
  PERPS_ORDER_ERROR_CODES,
  PERPS_ORDER_SUBMIT_ORIGINS,
  BRIDGE_DEPOSIT_NOTICE_STEPS,
  BRIDGE_DEPOSIT_NOTICE_ROUTES,
  BRIDGE_DEPOSIT_NOTICE_REASONS,
  BRIDGE_DEPOSIT_RESERVE_CAUSES,
  BRIDGE_DEPOSIT_SUBMIT_PRODUCERS,
  DAPP_APPROVAL_REQUEST_TYPES,
  DEADLETTER_NOTE_REASONS,
  MIDEN_NAME_REGISTRATION_FAILURES,
  MIDEN_NAME_REGISTRATION_PRODUCERS,
  PERPS_FUNDING_QUOTE_FAILURES,
  PERPS_FUNDING_QUOTE_PRODUCERS,
  PREDICTIONS_ERROR_CODES,
  PREDICTIONS_WITHDRAW_PRODUCERS,
  RED_PACKET_COPY_FAILURE_REASONS,
  RED_PACKET_COPY_METHODS,
  RED_PACKET_DOCUMENT_FOCUSED
} from './ui-producer-diagnostics';
import { USER_ERROR_IDS, USER_ERROR_SURFACES } from './user-visible-error';
import {
  VAULT_SHORTFALL_BALANCE_STATES,
  VAULT_SHORTFALL_KINDS,
  VAULT_SHORTFALL_NOTE_COUNTS,
  VAULT_SHORTFALL_PENDING_SENDS
} from './vault-shortfall-diagnostics';
import {
  EXTENSION_VIEW_COUNTS,
  EXTENSION_VIEW_NAMES,
  OFFSCREEN_VIEW_STATES,
  SHARED_MEMORY_PROBES
} from './wasm-startup';

const crashReportPolicy = (): string => {
  const policy = readFileSync(join(__dirname, '..', '..', '..', 'docs/privacy/index.md'), 'utf8');
  const section = policy.slice(policy.indexOf('### Crash reports'));
  return section.slice(0, section.indexOf('\n#', 1));
};

// The backticked values in the parenthetical that follows the field's phrase, so two fields in one sentence are
// each read from their own list.
const listedAfter = (text: string, phrase: string): string[] => {
  const at = text.indexOf(phrase);
  if (at === -1) return [];
  const open = text.indexOf('(', at + phrase.length);
  const close = text.indexOf(')', open);
  if (open === -1 || close === -1) return [];
  return [...text.slice(open, close).matchAll(/`([^`]+)`/g)].map(match => match[1] ?? '');
};

const allListedAfter = (text: string, phrase: string): string[][] => {
  const lists: string[][] = [];
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(phrase, from);
    if (at === -1) break;
    const after = at + phrase.length;
    const open = text.indexOf('(', after);
    if (open !== -1 && /^`?\s*$/.test(text.slice(after, open))) {
      const close = text.indexOf(')', open);
      if (close !== -1) {
        lists.push([...text.slice(open, close).matchAll(/`([^`]+)`/g)].map(match => match[1] ?? ''));
      }
    }
    from = after;
  }
  return lists;
};

const FIELDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['the execution route', EXECUTION_ROUTES],
  ['Proof-wait availability', PROOF_WAIT_AVAILABILITIES],
  ['the authentication observation', AUTH_OBSERVATIONS],
  ['auth argument presence', AUTH_ARG_PRESENCE],
  ['Startup eligibility stage', STARTUP_ELIGIBILITY_STAGES],
  ['startup eligibility reason', STARTUP_ELIGIBILITY_REASONS],
  ['startup eligibility request failure', BOUNDED_JSON_FAILURES],
  ['startup eligibility retry', STARTUP_ELIGIBILITY_RETRIES],
  ["the node's consume verdict", CONSUME_VERDICTS],
  ['storage owner', STORAGE_OWNERS],
  ['storage operation', STORAGE_OPERATIONS],
  ['page visibility', PAGE_VISIBILITY],
  ['which message it was', USER_ERROR_IDS],
  ['which kind of display showed it', USER_ERROR_SURFACES],
  ['shared memory could still grow', SHARED_MEMORY_PROBES],
  ['non-shared memory could still grow', SHARED_MEMORY_PROBES],
  ['smaller shared memory could still grow', SHARED_MEMORY_PROBES],
  ["the App's own pages", EXTENSION_VIEW_COUNTS],
  ['which extension page was open', EXTENSION_VIEW_NAMES],
  ['hidden offscreen page was open', OFFSCREEN_VIEW_STATES],
  ['the state the background held for that approval', CONFIRMATION_HANDLER_STATES],
  ['the shape of the id the request carried', CONFIRMATION_REQUEST_SHAPES],
  ['what the background still remembered of recent approvals', CONFIRMATION_REGISTRY_STATES],
  ['how long the background had been running', BACKGROUND_AGES],
  ['how the approval window was last loaded', PAGE_NAVIGATIONS],
  ['reconnected to the background', ['true', 'false']],
  ['the preparation step that failed', PROPOSAL_STEPS],
  ['the local account-read outcome', SERVICE_ACCOUNT_READ_OUTCOMES],
  ['the service-load phase that failed', PROPOSAL_SERVICE_LOAD_PHASES],
  ['the GameCoin purchase build failure reason', PURCHASE_BUILD_REASONS],
  ['the proof-freshness check outcome', PROOF_FRESHNESS_REASONS],
  ['the proof-freshness gate phase', PROOF_FRESHNESS_PHASES],
  ['the proof-freshness read attempts', PROOF_FRESHNESS_ATTEMPTS],
  ['the tip-read error class', PROOF_FRESHNESS_ERROR_CLASSES],
  ['the proof-freshness first-attempt error class', PROOF_FRESHNESS_FIRST_ERROR_CLASSES],
  ['the proof-freshness timeout path', PROOF_FRESHNESS_TIMEOUT_PATHS],
  ['the proof-freshness elapsed bucket', PROOF_FRESHNESS_ELAPSED_BUCKETS],
  ['the proof-freshness re-execution', PROOF_FRESHNESS_REEXECUTIONS],
  ['the proof-freshness unsettled tip reads', PROOF_FRESHNESS_UNSETTLED_TIP_READS],
  ['the stale-proof stop reason', STALE_PROOF_REASONS],
  ['the stale-proof gate phase', STALE_PROOF_PHASES],
  ['the stale-proof re-executions', STALE_PROOF_REEXECUTIONS],
  ['the stale-proof prove pace', STALE_PROOF_PACES],
  ['the stale-proof pass prover', STALE_PROOF_PASS_PROVERS],
  ['the stale-proof fallback reason', STALE_PROOF_FALLBACK_REASONS],
  ['the stale-proof dominant leg', STALE_PROOF_DOMINANT_LEGS],
  ['the stale-proof prior phase', STALE_PROOF_PRIOR_PHASES],
  ['the proposal-creation API', PROPOSAL_CREATE_APIS],
  ['the proposal-creation error family', PROPOSAL_CREATE_WIRE_FAMILIES],
  ['the consume-note verification failure reason', PROPOSAL_CREATE_NOTE_VERIFY_REASONS],
  ['the vault-shortfall kind', VAULT_SHORTFALL_KINDS],
  ['the vault balance state', VAULT_SHORTFALL_BALANCE_STATES],
  ['whether another unfinished outgoing transaction was queued or in progress', VAULT_SHORTFALL_PENDING_SENDS],
  ['the consumed note count category', VAULT_SHORTFALL_NOTE_COUNTS],
  ['the preflight-sync error class', PREFLIGHT_SYNC_ERROR_CLASSES],
  ['which check refused it', PROPOSAL_GUARDS],
  ['which security change failed', SECURITY_CHANGE_ACTIONS],
  ['two fixed events', DIAGNOSTIC_LOG_EVENTS],
  ['the operation it is about', DIAGNOSTIC_OPERATIONS],
  ['the step it describes', DIAGNOSTIC_STEPS],
  ['how that step ended', DIAGNOSTIC_STEP_OUTCOMES],
  ['how the operation ended', DIAGNOSTIC_END_OUTCOMES],
  ['how long it took, as a range', DIAGNOSTIC_DURATIONS],
  ['the finishing step that failed', COMPLETION_STEPS],
  ['which finishing check refused it', COMPLETION_GUARDS],
  ["is one of the account's signers on chain", GUARDIAN_SIGNER_IN_SET],
  ["which of the account's keys signed it", GUARDIAN_SIGNING_KEYS],
  ['still waiting for its everyday key to be replaced', HOT_KEY_ROTATION_PENDING],
  ['the label that says so', [RELAY_SERVICE]],
  ['changed in the 30 seconds before', RELAY_CONNECTIVITY],
  ["whether the App's window was on screen", RELAY_VISIBILITY],
  ['which App window it was', RELAY_SURFACES],
  ['whether the connect-wallet screen was open in that window', RELAY_TRIGGERS],
  ['whether the relay had connected in that window before', ['true', 'false']],
  ['how many relay failures that window had seen', RELAY_FAILURE_BUCKETS],
  ['; native origin', REOWN_NATIVE_ORIGINS],
  ['; wallet response code', REOWN_WALLET_RESPONSE_CODES],
  ['; request age', REOWN_REQUEST_AGES],
  ['; publication observation', REOWN_PUBLICATIONS],
  ['; background observation', REOWN_BACKGROUND_ANSWERS],
  ['wallet request client', BRIDGE_RECEIVE_REQUEST_CLIENTS],
  ['the timeout phase', BRIDGE_TIMEOUT_PHASES],
  ['the timeout cutoff basis', BRIDGE_TIMEOUT_CUTOFF_BASES],
  ['the timeout mint-claim check', BRIDGE_TIMEOUT_MINT_CLAIMS],
  ['the timeout source hash', BRIDGE_TIMEOUT_PRESENCE],
  ['the timeout ownership', BRIDGE_TIMEOUT_YES_NO],
  ['the timeout CCTP leg', BRIDGE_TIMEOUT_PRESENCE],
  ['whether the burn requested forwarding', BRIDGE_TIMEOUT_CCTP_FORWARDED],
  ['the timeout CCTP forward state', BRIDGE_TIMEOUT_CCTP_FORWARD_STATES],
  ['the timeout CCTP proof presence', BRIDGE_TIMEOUT_CCTP_PROOFS],
  ['the timeout CCTP execute hash', BRIDGE_TIMEOUT_PRESENCE],
  ['the timeout CCTP reopen history', BRIDGE_TIMEOUT_CCTP_REOPENED],
  ['the relay revert error class', BRIDGE_RELAY_ERRORS],
  ['the inbound bridge failure origin', BRIDGE_RECEIVE_FAILURE_ORIGINS],
  ['the inbound bridge source network', BRIDGE_SOURCE_NETWORKS],
  ['`epochExecutePhase`', EPOCH_EXECUTE_PHASES],
  ['`epochExecuteTransportError`', EPOCH_EXECUTE_TRANSPORT_ERRORS],
  ['`epochSolveSubstep`', EPOCH_SOLVE_SUBSTEPS],
  ['`epochSolveRevertFamily`', EPOCH_SOLVE_REVERT_FAMILIES],
  ['`reownAbsenceReason`', REOWN_ABSENCE_REASONS]
];

it.each(FIELDS)('the privacy policy lists exactly the values a crash report can carry after "%s"', (phrase, values) => {
  expect(new Set(listedAfter(crashReportPolicy(), phrase))).toEqual(new Set(values));
});

const mutationCases = FIELDS.flatMap(([phrase, values]) => values.map(value => ({ phrase, value })));

it.each(mutationCases)(
  'detects a missing $value or an extra value only in the list for "$phrase"',
  ({ phrase, value }) => {
    const policy = crashReportPolicy();
    const at = policy.indexOf(phrase);
    const open = at === -1 ? -1 : policy.indexOf('(', at + phrase.length);
    const close = open === -1 ? -1 : policy.indexOf(')', open);
    const list = policy.slice(open, close);
    const missing = policy.slice(0, open) + list.replace(`\`${value}\``, '') + policy.slice(close);
    const extra = policy.slice(0, close) + ', `unlisted_storage_value`' + policy.slice(close);
    expect(missing).not.toBe(policy);
    expect(extra).not.toBe(policy);
    for (const [registered, values] of FIELDS) {
      expect(new Set(listedAfter(missing, registered))).toEqual(
        new Set(registered === phrase ? values.filter(listed => listed !== value) : values)
      );
      expect(new Set(listedAfter(extra, registered))).toEqual(
        new Set(registered === phrase ? [...values, 'unlisted_storage_value'] : values)
      );
    }
  }
);

it("tells a value missing from one field's list, or listed but never sent, from a correct list", () => {
  const policy = crashReportPolicy();
  const withoutViewsValue = policy.replace('`4+` or `unavailable`)', '`4+`)');
  expect(withoutViewsValue).not.toBe(policy);
  expect(new Set(listedAfter(withoutViewsValue, "the App's own pages"))).not.toEqual(new Set(EXTENSION_VIEW_COUNTS));
  expect(new Set(listedAfter(withoutViewsValue, 'shared memory could still grow'))).toEqual(
    new Set(SHARED_MEMORY_PROBES)
  );
  const withExtraValue = policy.replace('`grew`,', '`grew`, `shrank`,');
  expect(withExtraValue).not.toBe(policy);
  expect(new Set(listedAfter(withExtraValue, 'shared memory could still grow'))).not.toEqual(
    new Set(SHARED_MEMORY_PROBES)
  );
});

it('states the retention of the diagnostic records once, apart from the 90 days of crash reports', () => {
  const policy = readFileSync(join(__dirname, '..', '..', '..', 'docs/privacy/index.md'), 'utf8');
  const section = (heading: string) => {
    const start = policy.indexOf(`## ${heading}`);
    return policy.slice(start, policy.indexOf('\n## ', start + 1));
  };
  const retention = section('How long we keep data')
    .split('\n')
    .filter(line => line.startsWith('- '));
  const ninetyDays = retention.filter(line => line.includes('90 days') && !line.includes('30 days'));
  expect(ninetyDays.some(line => /diagnostic records/i.test(line))).toBe(false);
  expect(retention.filter(line => line.includes('Diagnostic records') && line.includes('30 days'))).toHaveLength(1);
  expect(section('Who processes this data')).not.toContain('Sentry are configured to delete data after 90 days');
});

it.each([
  ['featureUnavailableFeature', FEATURE_UNAVAILABLE_FEATURES],
  ['featureUnavailableReason', FEATURE_UNAVAILABLE_REASONS],
  ['confirmApprovalFailureOrigin', CONFIRM_APPROVAL_FAILURE_ORIGINS],
  ['earnDepositSubmitOrigin', EARN_DEPOSIT_SUBMIT_ORIGINS],
  ['swapSubmitFailureOrigin', SWAP_SUBMIT_FAILURE_ORIGINS],
  ['faucetFailurePhase', FAUCET_FAILURE_PHASES],
  ['submissionFeedbackBranch', SUBMISSION_FEEDBACK_BRANCHES],
  ['submissionRejectedEndpoint', SUBMIT_ENDPOINTS],
  ['submissionRejectedStatus', SUBMIT_GRPC_STATUSES],
  ['pendingRetryReason', PENDING_RETRY_REASONS],
  ['recipientValidationStage', RECIPIENT_VALIDATION_STAGES],
  ['tokenScaleProducer', TOKEN_SCALE_PRODUCERS],
  ['invalidAmountProducer', INVALID_AMOUNT_PRODUCERS],
  ['backupExportFailureStage', BACKUP_EXPORT_FAILURE_STAGES],
  ['backupNetworkFailureStage', BACKUP_NETWORK_FAILURE_STAGES],
  ['guardianOutageReason', GUARDIAN_OUTAGE_REASONS],
  ['perpsOrderSubmitOrigin', PERPS_ORDER_SUBMIT_ORIGINS],
  ['perpsOrderErrorCode', PERPS_ORDER_ERROR_CODES],
  ['bridgeDepositNoticeStep', BRIDGE_DEPOSIT_NOTICE_STEPS],
  ['bridgeDepositNoticeRoute', BRIDGE_DEPOSIT_NOTICE_ROUTES],
  ['bridgeDepositNoticeReason', BRIDGE_DEPOSIT_NOTICE_REASONS],
  ['bridgeDepositReserveCause', BRIDGE_DEPOSIT_RESERVE_CAUSES],
  ['deadletterNoteReason', DEADLETTER_NOTE_REASONS],
  ['midenNameRegistrationProducer', MIDEN_NAME_REGISTRATION_PRODUCERS],
  ['midenNameRegistrationFailure', MIDEN_NAME_REGISTRATION_FAILURES],
  ['predictionsWithdrawProducer', PREDICTIONS_WITHDRAW_PRODUCERS],
  ['predictionsErrorCode', PREDICTIONS_ERROR_CODES],
  ['perpsFundingQuoteProducer', PERPS_FUNDING_QUOTE_PRODUCERS],
  ['perpsFundingQuoteFailure', PERPS_FUNDING_QUOTE_FAILURES],
  ['bridgeDepositSubmitProducer', BRIDGE_DEPOSIT_SUBMIT_PRODUCERS],
  ['bridgeSourceRoute', BRIDGE_SOURCE_ROUTES],
  ['dappApprovalRequestType', DAPP_APPROVAL_REQUEST_TYPES],
  ['copyMethod', RED_PACKET_COPY_METHODS],
  ['copyFailureReason', RED_PACKET_COPY_FAILURE_REASONS],
  ['documentFocused', RED_PACKET_DOCUMENT_FOCUSED]
] as const)('documents the exact closed UI producer values for %s', (field, values) => {
  expect(new Set(listedAfter(crashReportPolicy(), field))).toEqual(new Set(values));
});

it.each<[string, readonly string[]]>([
  ['submitApproachHidden', QUEUE_HIDDEN_BUCKETS],
  ['proofWindow', PROOF_WINDOW_BUCKETS],
  ['preSubmitElapsed', PRE_SUBMIT_ELAPSED_BUCKETS],
  ['preSubmitHidden', QUEUE_HIDDEN_BUCKETS],
  ['preSubmitDominantPhase', PRE_SUBMIT_DOMINANT_PHASES],
  ['approvalExpiredReexecution', APPROVAL_EXPIRED_REEXECUTIONS],
  ['submitHidden', SUBMIT_HIDDEN_ANSWERS],
  ['submitLeg', SUBMIT_LEG_BUCKETS],
  ['stateConflictKind', STATE_CONFLICT_KINDS],
  ['concurrentActiveTx', CONCURRENT_ACTIVE_TX_STATES],
  ['recentStateConflict', RECENT_STATE_CONFLICT_STATES],
  ['accountCommitmentRelation', ACCOUNT_COMMITMENT_RELATIONS],
  ['backpressureReason', BACKPRESSURE_REASONS],
  ['candidateAbandonOutcome', CANDIDATE_ABANDON_OUTCOMES],
  ['deferralCount', DEFERRAL_COUNT_BUCKETS],
  ['headOfLineType', HEAD_OF_LINE_TYPES],
  ['headOfLineStatus', HEAD_OF_LINE_STATUSES],
  ['headOfLineStage', HEAD_OF_LINE_STAGES],
  ['headOfLineAgeBucket', HEAD_OF_LINE_AGE_BUCKETS],
  ['queueLoopIdleReason', QUEUE_LOOP_IDLE_REASONS],
  ['hotKeyWrapFormat', HOT_KEY_WRAP_FORMATS],
  ['hotKeyOpStage', HOT_KEY_OP_STAGES],
  ['hotKeyHardwareClass', HOT_KEY_HARDWARE_CLASSES],
  ['hotKeyKeystoreTransient', HOT_KEY_KEYSTORE_TRANSIENTS],
  ['kernelProgramSubcause', KERNEL_PROGRAM_SUBCAUSES],
  ['kernelProgramEvent', KERNEL_PROGRAM_EVENTS],
  ['kernelProgramUnknownReason', KERNEL_PROGRAM_UNKNOWN_REASONS],
  ['kernelProgramTextShape', KERNEL_PROGRAM_TEXT_SHAPES],
  ['earnAction', EARN_ACTIONS],
  ['spentElsewhereActor', SPENT_ELSEWHERE_ACTORS],
  ['proposalEffectRefusalReason', PROPOSAL_EFFECT_REFUSAL_REASONS],
  ['earnSettlementFromPhase', EARN_SETTLEMENT_FROM_PHASES],
  ['earnSettlementSubmissionState', EARN_SETTLEMENT_SUBMISSION_STATES],
  ['earnSettlementStep', EARN_SETTLEMENT_STEPS],
  ['earnSettlementErrorClass', EARN_SETTLEMENT_ERROR_CLASSES],
  ['storageFailureReason', WALLET_STORAGE_FAILURE_REASONS],
  ['storageFailureKind', WALLET_STORAGE_FAILURE_KINDS],
  ['storageFailurePhase', WALLET_STORAGE_FAILURE_PHASES],
  ['storageFailureSite', WALLET_STORAGE_FAILURE_SITES],
  ['storageGenerationMismatchKind', WALLET_STORAGE_GENERATION_MISMATCH_KINDS],
  ['storageRecoveryStage', WALLET_STORAGE_RECOVERY_STAGES],
  ['storageRecoveryHasJournal', ['true', 'false']],
  ['storageRecoveryCause', WALLET_STORAGE_RECOVERY_CAUSES],
  ['storageRecoveryJournalStep', WALLET_STORAGE_RECOVERY_JOURNAL_STEPS]
])('documents the exact closed submit report values for %s', (field, values) => {
  const lists = allListedAfter(crashReportPolicy(), field);
  expect(lists.length).toBeGreaterThan(0);
  for (const list of lists) {
    expect(new Set(list)).toEqual(new Set(values));
  }
});

it('rejects a second mismatched parenthetical list for proofWindow', () => {
  const policyWithDrift = `${crashReportPolicy()}\n- Extra proofWindow (\`stale_value\`) note.`;
  const lists = allListedAfter(policyWithDrift, 'proofWindow');
  expect(lists).toHaveLength(2);
  expect(new Set(lists[0])).toEqual(new Set(PROOF_WINDOW_BUCKETS));
  expect(new Set(lists[1])).not.toEqual(new Set(PROOF_WINDOW_BUCKETS));
});

// Sentry's default password rule reads property names and string values alike, and a client allowlist cannot undo it.
it('sends the closed submit report under names and values the default scrub leaves alone', () => {
  const sensitive = /auth|token|secret|password|passwd|pwd|credential|api_?key|private_?key|bearer|session/i;
  const sent = [
    'submitApproachHidden',
    'proofWindow',
    'preSubmitElapsed',
    'preSubmitHidden',
    'preSubmitDominantPhase',
    'approvalExpiredReexecution',
    'submitHidden',
    'submitLeg',
    'stateConflictKind',
    'concurrentActiveTx',
    'recentStateConflict',
    'accountCommitmentRelation',
    'preflightSyncErrorClass',
    'backpressureReason',
    'candidateAbandonOutcome',
    'deferralCount',
    'headOfLineType',
    'headOfLineStatus',
    'headOfLineStage',
    'headOfLineAgeBucket',
    'queueLoopIdleReason',
    'hotKeyWrapFormat',
    'hotKeyOpStage',
    'hotKeyHardwareClass',
    'hotKeyKeystoreTransient',
    'kernelProgramSubcause',
    'kernelProgramEvent',
    'kernelProgramUnknownReason',
    'kernelProgramTextShape',
    'earnAction',
    'spentElsewhereActor',
    'proposalEffectRefusalReason',
    'earnSettlementFromPhase',
    'earnSettlementSubmissionState',
    'earnSettlementStep',
    'earnSettlementErrorClass',
    'proofFreshnessFirstErrorClass',
    'proofFreshnessTimeoutPath',
    'proofFreshnessElapsedBucket',
    'proofFreshnessReexecution',
    'proofFreshnessUnsettledTipReads',
    'staleProofPassProver',
    'staleProofFallbackReason',
    'staleProofDominantLeg',
    'staleProofPriorPhase',
    'storageFailureReason',
    'storageFailureKind',
    'storageFailurePhase',
    'storageFailureSite',
    'storageGenerationMismatchKind',
    'storageRecoveryStage',
    'storageRecoveryHasJournal',
    'storageRecoveryCause',
    'storageRecoveryJournalStep',
    'perpsOrderSubmitOrigin',
    'perpsOrderErrorCode',
    'bridgeRelayError',
    'bridgeReceiveFailureOrigin',
    'bridgeSourceNetwork',
    'bridgeDepositNoticeStep',
    'bridgeDepositNoticeRoute',
    'bridgeDepositNoticeReason',
    'bridgeDepositReserveCause',
    'deadletterNoteReason',
    'midenNameRegistrationProducer',
    'midenNameRegistrationFailure',
    'predictionsWithdrawProducer',
    'predictionsErrorCode',
    'perpsFundingQuoteProducer',
    'perpsFundingQuoteFailure',
    'bridgeDepositSubmitProducer',
    'bridgeSourceRoute',
    'dappApprovalRequestType',
    'copyMethod',
    'copyFailureReason',
    'documentFocused',
    'epochExecutePhase',
    'epochExecuteTransportError',
    'epochSolveSubstep',
    'epochSolveRevertFamily',
    ...QUEUE_HIDDEN_BUCKETS,
    ...PROOF_WINDOW_BUCKETS,
    ...PRE_SUBMIT_ELAPSED_BUCKETS,
    ...PRE_SUBMIT_DOMINANT_PHASES,
    ...APPROVAL_EXPIRED_REEXECUTIONS,
    ...SUBMIT_HIDDEN_ANSWERS,
    ...SUBMIT_LEG_BUCKETS,
    ...STATE_CONFLICT_KINDS,
    ...CONCURRENT_ACTIVE_TX_STATES,
    ...RECENT_STATE_CONFLICT_STATES,
    ...ACCOUNT_COMMITMENT_RELATIONS,
    ...PREFLIGHT_SYNC_ERROR_CLASSES,
    ...BACKPRESSURE_REASONS,
    ...CANDIDATE_ABANDON_OUTCOMES,
    ...DEFERRAL_COUNT_BUCKETS,
    ...HEAD_OF_LINE_TYPES,
    ...HEAD_OF_LINE_STATUSES,
    ...HEAD_OF_LINE_STAGES,
    ...HEAD_OF_LINE_AGE_BUCKETS,
    ...QUEUE_LOOP_IDLE_REASONS,
    ...HOT_KEY_WRAP_FORMATS,
    ...HOT_KEY_OP_STAGES,
    ...HOT_KEY_HARDWARE_CLASSES,
    ...HOT_KEY_KEYSTORE_TRANSIENTS,
    ...KERNEL_PROGRAM_SUBCAUSES,
    ...KERNEL_PROGRAM_EVENTS,
    ...KERNEL_PROGRAM_UNKNOWN_REASONS,
    ...KERNEL_PROGRAM_TEXT_SHAPES,
    ...EARN_ACTIONS,
    ...SPENT_ELSEWHERE_ACTORS,
    ...PROPOSAL_EFFECT_REFUSAL_REASONS,
    ...EARN_SETTLEMENT_FROM_PHASES,
    ...EARN_SETTLEMENT_SUBMISSION_STATES,
    ...EARN_SETTLEMENT_STEPS,
    ...EARN_SETTLEMENT_ERROR_CLASSES,
    ...PROOF_FRESHNESS_FIRST_ERROR_CLASSES,
    ...PROOF_FRESHNESS_TIMEOUT_PATHS,
    ...PROOF_FRESHNESS_ELAPSED_BUCKETS,
    ...PROOF_FRESHNESS_REEXECUTIONS,
    ...PROOF_FRESHNESS_UNSETTLED_TIP_READS,
    ...STALE_PROOF_PASS_PROVERS,
    ...STALE_PROOF_FALLBACK_REASONS,
    ...STALE_PROOF_DOMINANT_LEGS,
    ...STALE_PROOF_PRIOR_PHASES,
    ...WALLET_STORAGE_FAILURE_REASONS,
    ...WALLET_STORAGE_FAILURE_KINDS,
    ...WALLET_STORAGE_FAILURE_PHASES,
    ...WALLET_STORAGE_FAILURE_SITES,
    ...WALLET_STORAGE_GENERATION_MISMATCH_KINDS,
    ...WALLET_STORAGE_RECOVERY_STAGES,
    ...WALLET_STORAGE_RECOVERY_CAUSES,
    ...WALLET_STORAGE_RECOVERY_JOURNAL_STEPS,
    ...PERPS_ORDER_SUBMIT_ORIGINS,
    ...PERPS_ORDER_ERROR_CODES,
    ...BRIDGE_RELAY_ERRORS,
    ...BRIDGE_RECEIVE_FAILURE_ORIGINS,
    ...BRIDGE_SOURCE_NETWORKS,
    ...BRIDGE_DEPOSIT_NOTICE_STEPS,
    ...BRIDGE_DEPOSIT_NOTICE_ROUTES,
    ...BRIDGE_DEPOSIT_NOTICE_REASONS,
    ...BRIDGE_DEPOSIT_RESERVE_CAUSES,
    ...DEADLETTER_NOTE_REASONS,
    ...MIDEN_NAME_REGISTRATION_PRODUCERS,
    ...MIDEN_NAME_REGISTRATION_FAILURES,
    ...PREDICTIONS_WITHDRAW_PRODUCERS,
    ...PREDICTIONS_ERROR_CODES,
    ...PERPS_FUNDING_QUOTE_PRODUCERS,
    ...PERPS_FUNDING_QUOTE_FAILURES,
    ...BRIDGE_DEPOSIT_SUBMIT_PRODUCERS,
    ...BRIDGE_SOURCE_ROUTES,
    ...DAPP_APPROVAL_REQUEST_TYPES,
    ...RED_PACKET_COPY_METHODS,
    ...RED_PACKET_COPY_FAILURE_REASONS,
    ...RED_PACKET_DOCUMENT_FOCUSED,
    ...EPOCH_EXECUTE_PHASES,
    ...EPOCH_EXECUTE_TRANSPORT_ERRORS,
    ...EPOCH_SOLVE_SUBSTEPS,
    ...EPOCH_SOLVE_REVERT_FAMILIES
  ];
  expect(sent.filter(text => sensitive.test(text))).toEqual([]);
});

it.each([
  [
    'earnPositionsLoadStage',
    ['configuration', 'owner_lookup', 'request', 'response_decode', 'position_decode', 'unrecorded']
  ],
  ['earnPositionsLoadOutcome', ['complete_failure', 'partial_failure']]
])('documents the exact Earn load observations for %s', (field, values) => {
  expect(new Set(listedAfter(crashReportPolicy(), field))).toEqual(new Set(values));
});

it('documents every closed burnFeeFailure value', () => {
  expect(new Set(listedAfter(crashReportPolicy(), 'burnFeeFailure'))).toEqual(
    new Set([
      'configuration_failed',
      'native_asset_failed',
      'request_build_failed',
      'dry_run_failed',
      'dry_run_interrupted',
      'result_decode_failed',
      'probe_mismatch',
      'busy_exhausted',
      'request_failed',
      'estimate_failed'
    ])
  );
});

it.each<[string, readonly string[]]>([
  ['mainnetAccessCheckFailure', ['endpoint_resolve', 'sdk_ready', 'rpc_client', 'invitation_check', 'unrecorded']],
  ['mainnetAccessCodeRejectionOrigin', ['eligibility_check', 'registration_redemption']],
  ['noteClaimFailureOrigin', ['queue_single', 'queue_batch', 'transaction_row']],
  [
    'uiFailureKind',
    ['network', 'rpc', 'proving', 'validation', 'storage', 'access_denied', 'timeout', 'unknown', 'unavailable']
  ]
])('documents exact caller categories for %s', (field, values) => {
  expect(new Set(listedAfter(crashReportPolicy(), field))).toEqual(new Set(values));
});
it('documents the exact retry notice origins', () => {
  expect(new Set(listedAfter(crashReportPolicy(), 'retryNoticeOrigin'))).toEqual(
    new Set(['history_primary', 'history_earn_receive', 'history_payback', 'status_screen'])
  );
});

const crashReportBullet = (heading: string): string =>
  crashReportPolicy()
    .split('\n')
    .find(line => line.startsWith(`- **${heading}**`)) ?? '';

it('scopes the proposal-creation trio to the Creating a proposal bullet rather than Vault shortfalls', () => {
  const creating = crashReportBullet('Creating a proposal');
  const shortfalls = crashReportBullet('Vault shortfalls');
  for (const phrase of [
    'the proposal-creation API',
    'the proposal-creation error family',
    'the consume-note verification failure reason'
  ]) {
    expect(creating).toContain(phrase);
    expect(shortfalls).not.toContain(phrase);
  }
  expect(creating).toContain('consume_notes');
  for (const api of PROPOSAL_CREATE_APIS.filter(name => name !== 'consume_notes')) {
    expect(creating).toContain(`\`${api}\``);
  }
  const proposalCreateLine =
    closedTerminalPolicy()
      .split('\n')
      .find(line => line.startsWith('- `proposalCreateApi`')) ?? '';
  expect(creating).not.toMatch(/insufficient[- ]vault[- ]asset|vault[- ]shortfall/i);
  expect(proposalCreateLine).not.toBe('');
  expect(proposalCreateLine).not.toMatch(/insufficient[- ]vault[- ]asset|vault[- ]shortfall/i);
});

const closedTerminalPolicy = (): string => {
  const policy = readFileSync(join(__dirname, '..', '..', '..', 'docs/privacy/index.md'), 'utf8');
  return policy.slice(policy.indexOf('### Closed terminal transaction observations'));
};

it.each<[string, readonly string[]]>([
  ['proposalCreateNoteVerifyReason', PROPOSAL_CREATE_NOTE_VERIFY_REASONS],
  ['swapSettleKind', SWAP_SETTLE_KINDS],
  ['claimElsewhereExit', CLAIM_ELSEWHERE_EXITS],
  ['claimElsewhereNoteState', CLAIM_ELSEWHERE_NOTE_STATES],
  ['claimElsewhereHistoryState', CLAIM_ELSEWHERE_HISTORY_STATES],
  ['reapStartRelation', REAP_START_RELATIONS],
  ['reapTrigger', REAP_TRIGGERS],
  ['reapAgeBucket', REAP_AGE_BUCKETS],
  ['reapFurthestStage', REAP_FURTHEST_STAGES],
  ['reapGuardianCandidate', REAP_GUARDIAN_CANDIDATES],
  ['reapMayHaveSubmitted', REAP_MAY_HAVE_SUBMITTED],
  ['offscreenGuardianSubstep', OFFSCREEN_GUARDIAN_SUBSTEPS],
  ['offscreenGuardianPass', OFFSCREEN_GUARDIAN_PASSES],
  ['offscreenGuardianErrorClass', OFFSCREEN_GUARDIAN_ERROR_CLASSES],
  ['offscreenGuardianSignReason', OFFSCREEN_GUARDIAN_SIGN_REASONS],
  ['offscreenGuardianSubmitGateReason', OFFSCREEN_GUARDIAN_SUBMIT_GATE_REASONS],
  ['offscreenDeadlineOwner', OFFSCREEN_DEADLINE_OWNERS],
  ['offscreenDeadlineKiller', OFFSCREEN_DEADLINE_KILLERS],
  ['offscreenDeadlineTimer', OFFSCREEN_DEADLINE_TIMERS],
  ['timeoutOrigin', TIMEOUT_ORIGINS],
  ['offscreenTransportCallSite', OFFSCREEN_TRANSPORT_CALL_SITES],
  ['offscreenTransportErrorKind', OFFSCREEN_TRANSPORT_ERROR_KINDS],
  ['offscreenTransportMessageShape', OFFSCREEN_TRANSPORT_MESSAGE_SHAPES],
  ['signingTimeoutSource', SIGNING_TIMEOUT_SOURCES],
  ['signingStepWaitBucket', SIGNING_STEP_WAIT_BUCKETS],
  ['chainSyncTimeoutOwner', CHAIN_SYNC_TIMEOUT_OWNERS],
  ['tipPreparationSubstep', TIP_PREPARATION_SUBSTEPS],
  ['tipPreparationTimeoutSource', TIP_PREPARATION_TIMEOUT_SOURCES]
])('documents the exact closed stuck-reap values for %s', (field, values) => {
  expect(new Set(listedAfter(closedTerminalPolicy(), field))).toEqual(new Set(values));
});

it('keeps closed stuck-reap names and values clear of Sentry default scrub patterns', () => {
  const sensitive = /auth|token|secret|password|passwd|pwd|credential|api_?key|private_?key|bearer|session/i;
  const sent = [
    'proposalCreateNoteVerifyReason',
    'swapSettleKind',
    'claimElsewhereExit',
    'claimElsewhereNoteState',
    'claimElsewhereHistoryState',
    'reapStartRelation',
    'reapTrigger',
    'reapAgeBucket',
    'reapFurthestStage',
    'reapGuardianCandidate',
    'reapMayHaveSubmitted',
    'offscreenGuardianSubstep',
    'offscreenGuardianPass',
    'offscreenGuardianErrorClass',
    'offscreenGuardianSignReason',
    'offscreenGuardianSubmitGateReason',
    'offscreenDeadlineOwner',
    'offscreenDeadlineKiller',
    'offscreenDeadlineTimer',
    'timeoutOrigin',
    'offscreenTransportCallSite',
    'offscreenTransportErrorKind',
    'offscreenTransportMessageShape',
    'signingTimeoutSource',
    'signingStepWaitBucket',
    'chainSyncTimeoutOwner',
    'tipPreparationSubstep',
    'tipPreparationTimeoutSource',
    'proposalCreateApi',
    ...PROPOSAL_CREATE_APIS,
    ...PROPOSAL_CREATE_WIRE_FAMILIES,
    ...PROPOSAL_CREATE_NOTE_VERIFY_REASONS,
    ...SWAP_SETTLE_KINDS,
    ...CLAIM_ELSEWHERE_EXITS,
    ...CLAIM_ELSEWHERE_NOTE_STATES,
    ...CLAIM_ELSEWHERE_HISTORY_STATES,
    ...REAP_START_RELATIONS,
    ...REAP_TRIGGERS,
    ...REAP_AGE_BUCKETS,
    ...REAP_FURTHEST_STAGES,
    ...REAP_GUARDIAN_CANDIDATES,
    ...REAP_MAY_HAVE_SUBMITTED,
    ...OFFSCREEN_GUARDIAN_SUBSTEPS,
    ...OFFSCREEN_GUARDIAN_PASSES,
    ...OFFSCREEN_GUARDIAN_ERROR_CLASSES,
    ...OFFSCREEN_GUARDIAN_SIGN_REASONS,
    ...OFFSCREEN_GUARDIAN_SUBMIT_GATE_REASONS,
    ...OFFSCREEN_DEADLINE_OWNERS,
    ...OFFSCREEN_DEADLINE_KILLERS,
    ...OFFSCREEN_DEADLINE_TIMERS,
    ...TIMEOUT_ORIGINS,
    ...OFFSCREEN_TRANSPORT_CALL_SITES,
    ...OFFSCREEN_TRANSPORT_ERROR_KINDS,
    ...OFFSCREEN_TRANSPORT_MESSAGE_SHAPES,
    ...SIGNING_TIMEOUT_SOURCES,
    ...SIGNING_STEP_WAIT_BUCKETS,
    ...CHAIN_SYNC_TIMEOUT_OWNERS,
    ...TIP_PREPARATION_SUBSTEPS,
    ...TIP_PREPARATION_TIMEOUT_SOURCES
  ];
  expect(sent.filter(text => sensitive.test(text))).toEqual([]);
});
