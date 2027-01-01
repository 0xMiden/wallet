import {
  closedDiagnosticPair,
  ownDiagnosticData,
  rootDiagnosticStore,
  safeOwnDiagnosticData
} from './closed-root-diagnostics';

export const SWAP_SETTLE_KINDS = ['settle', 'reclaim', 'none', 'unavailable'] as const;
export type SwapSettleKind = (typeof SWAP_SETTLE_KINDS)[number];

export const CLAIM_ELSEWHERE_EXITS = [
  'ineligible_row',
  'poisoned_pipeline',
  'no_note_ids',
  'not_consumed_external',
  'read_error',
  'remove_lost_race',
  'requeue_lost_race',
  'deadline_exhausted',
  'unavailable'
] as const;
export type ClaimElsewhereExit = (typeof CLAIM_ELSEWHERE_EXITS)[number];

export const CLAIM_ELSEWHERE_NOTE_STATES = [
  'missing',
  'consumed_local',
  'processing',
  'committed',
  'expected_or_unverified',
  'invalid',
  'mixed',
  'unavailable'
] as const;
export type ClaimElsewhereNoteState = (typeof CLAIM_ELSEWHERE_NOTE_STATES)[number];

export const CLAIM_ELSEWHERE_HISTORY_STATES = [
  'read_timeout',
  'read_error',
  'decode_warning_unlisted',
  'page_truncated_unlisted',
  'complete_unlisted',
  'unavailable'
] as const;
export type ClaimElsewhereHistoryState = (typeof CLAIM_ELSEWHERE_HISTORY_STATES)[number];

export interface ClaimElsewhereDiagnostics {
  claimElsewhereExit: ClaimElsewhereExit;
  claimElsewhereNoteState?: ClaimElsewhereNoteState;
  claimElsewhereHistoryState?: ClaimElsewhereHistoryState;
}

export const CLAIM_ELSEWHERE_DIAGNOSTIC_KEYS = [
  'swapSettleKind',
  'claimElsewhereExit',
  'claimElsewhereNoteState',
  'claimElsewhereHistoryState'
] as const;

export const validateSwapSettleKind = (value: unknown): SwapSettleKind | undefined =>
  SWAP_SETTLE_KINDS.find(member => member === value);

/** Read `extraInputs.swapSettleKind` strictly from own data properties without invoking getters. */
export function classifySwapSettleKind(row: unknown): SwapSettleKind {
  try {
    const extraInputs = ownDiagnosticData(row, 'extraInputs');
    if (extraInputs === undefined) return 'none';
    if (typeof extraInputs !== 'object' || extraInputs === null || Array.isArray(extraInputs)) return 'unavailable';
    const kind = ownDiagnosticData(extraInputs, 'swapSettleKind');
    if (kind === undefined) return 'none';
    return kind === 'settle' || kind === 'reclaim' ? kind : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

const BASE_DIAGNOSTIC_FIELDS = {
  claimElsewhereExit: CLAIM_ELSEWHERE_EXITS.filter(
    exit => exit !== 'not_consumed_external' && exit !== 'deadline_exhausted'
  )
};
const NOT_CONSUMED_EXTERNAL_FIELDS = {
  claimElsewhereExit: ['not_consumed_external'] as const,
  claimElsewhereNoteState: CLAIM_ELSEWHERE_NOTE_STATES
};
const DEADLINE_EXHAUSTED_FIELDS = {
  claimElsewhereExit: ['deadline_exhausted'] as const,
  claimElsewhereHistoryState: CLAIM_ELSEWHERE_HISTORY_STATES
};

export const validateClaimElsewhereDiagnostics = (value: unknown): ClaimElsewhereDiagnostics | undefined => {
  const exit = safeOwnDiagnosticData(value, 'claimElsewhereExit');
  const fields =
    exit === 'not_consumed_external'
      ? NOT_CONSUMED_EXTERNAL_FIELDS
      : exit === 'deadline_exhausted'
        ? DEADLINE_EXHAUSTED_FIELDS
        : BASE_DIAGNOSTIC_FIELDS;
  return closedDiagnosticPair(value, fields);
};

const swapSettleStore = rootDiagnosticStore(validateSwapSettleKind);
export const annotateSwapSettleKind = swapSettleStore.annotate;
export const snapshotSwapSettleKind = swapSettleStore.snapshot;

const claimElsewhereStore = rootDiagnosticStore(validateClaimElsewhereDiagnostics);
export const annotateClaimElsewhereDiagnostics = claimElsewhereStore.annotate;
export const snapshotClaimElsewhereDiagnostics = claimElsewhereStore.snapshot;
