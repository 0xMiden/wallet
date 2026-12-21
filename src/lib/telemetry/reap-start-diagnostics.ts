import type { ITransactionStage } from 'lib/miden/db/types';

import { ownDiagnosticData } from './closed-root-diagnostics';

export const REAP_START_RELATIONS = ['before_realm_cutoff', 'at_or_after_realm_cutoff', 'unavailable'] as const;
export type ReapStartRelation = (typeof REAP_START_RELATIONS)[number];
export function classifyReapStartRelation(processingStartedAt: unknown, realmCutoff: unknown): ReapStartRelation {
  if (
    typeof processingStartedAt !== 'number' ||
    typeof realmCutoff !== 'number' ||
    !Number.isSafeInteger(processingStartedAt) ||
    !Number.isSafeInteger(realmCutoff) ||
    processingStartedAt <= 0 ||
    realmCutoff <= 0
  )
    return 'unavailable';
  return processingStartedAt < realmCutoff ? 'before_realm_cutoff' : 'at_or_after_realm_cutoff';
}

export const REAP_TRIGGERS = ['setup_heal', 'alarm_heal', 'tx_loop', 'unavailable'] as const;
export type ReapTrigger = (typeof REAP_TRIGGERS)[number];
export function classifyReapTrigger(trigger: unknown): ReapTrigger {
  return REAP_TRIGGERS.find(item => item === trigger) ?? 'unavailable';
}

export const REAP_AGE_BUCKETS = ['under_30m', '30m_to_1h', '1h_to_6h', '6h_to_24h', 'over_24h', 'unavailable'] as const;
export type ReapAgeBucket = (typeof REAP_AGE_BUCKETS)[number];
export function classifyReapAgeBucket(processingStartedAt: unknown, nowSeconds: unknown): ReapAgeBucket {
  if (
    typeof processingStartedAt !== 'number' ||
    typeof nowSeconds !== 'number' ||
    !Number.isSafeInteger(processingStartedAt) ||
    !Number.isSafeInteger(nowSeconds) ||
    processingStartedAt <= 0 ||
    nowSeconds <= 0
  )
    return 'unavailable';
  const ageSec = nowSeconds - processingStartedAt;
  if (!Number.isSafeInteger(ageSec) || ageSec <= 0) return 'unavailable';
  if (ageSec < 1800) return 'under_30m';
  if (ageSec < 3600) return '30m_to_1h';
  if (ageSec < 21600) return '1h_to_6h';
  if (ageSec < 86400) return '6h_to_24h';
  return 'over_24h';
}

const REAP_STAGE_RANK: Record<ITransactionStage, number> = {
  syncing: 1,
  'creating-proposal': 2,
  'signing-locally': 3,
  'signing-proposal': 4,
  sending: 5,
  executing: 6,
  proving: 7,
  submitting: 8,
  confirming: 9,
  delivering: 10,
  'registering-guardian': 11,
  'guardian-syncing': 12,
  'guardian-synced': 13,
  complete: 14
};

export const REAP_FURTHEST_STAGES = [
  'none',
  'syncing',
  'creating-proposal',
  'signing-locally',
  'signing-proposal',
  'sending',
  'executing',
  'proving',
  'submitting',
  'confirming',
  'delivering',
  'registering-guardian',
  'guardian-syncing',
  'guardian-synced',
  'complete',
  'unavailable'
] as const;
export type ReapFurthestStage = (typeof REAP_FURTHEST_STAGES)[number];

export function classifyReapFurthestStage(stageTimestamps: unknown): ReapFurthestStage {
  if (stageTimestamps === undefined) return 'none';
  if (typeof stageTimestamps !== 'object' || stageTimestamps === null || Array.isArray(stageTimestamps))
    return 'unavailable';
  try {
    let bestStage: ITransactionStage | undefined;
    let bestRank = 0;
    for (const key of Reflect.ownKeys(stageTimestamps)) {
      if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(REAP_STAGE_RANK, key)) return 'unavailable';
      const value = ownDiagnosticData(stageTimestamps, key);
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 'unavailable';
      const stage = key as ITransactionStage;
      const rank = REAP_STAGE_RANK[stage];
      if (rank > bestRank) {
        bestRank = rank;
        bestStage = stage;
      }
    }
    return bestStage ?? 'none';
  } catch {
    return 'unavailable';
  }
}

export const REAP_GUARDIAN_CANDIDATES = ['same_attempt', 'other_attempt', 'absent', 'unavailable'] as const;
export type ReapGuardianCandidate = (typeof REAP_GUARDIAN_CANDIDATES)[number];

export function classifyReapGuardianCandidate(guardianCandidate: unknown, attemptId: unknown): ReapGuardianCandidate {
  if (guardianCandidate === undefined) return 'absent';
  if (typeof guardianCandidate !== 'object' || guardianCandidate === null || Array.isArray(guardianCandidate))
    return 'unavailable';
  try {
    const candidateAttemptId = ownDiagnosticData(guardianCandidate, 'attemptId');
    if (typeof candidateAttemptId !== 'string' || !candidateAttemptId || typeof attemptId !== 'string' || !attemptId)
      return 'unavailable';
    return candidateAttemptId === attemptId ? 'same_attempt' : 'other_attempt';
  } catch {
    return 'unavailable';
  }
}

export const REAP_MAY_HAVE_SUBMITTED = ['yes', 'no', 'unavailable'] as const;
export type ReapMayHaveSubmitted = (typeof REAP_MAY_HAVE_SUBMITTED)[number];

export function classifyReapMayHaveSubmitted(mayHaveSubmitted: unknown): ReapMayHaveSubmitted {
  if (mayHaveSubmitted === true) return 'yes';
  if (mayHaveSubmitted === false || mayHaveSubmitted === undefined) return 'no';
  return 'unavailable';
}
