/**
 * Zero-import leaf types and storage constants for Seasonal Rewards.
 *
 * Kept strictly import-free so service-worker reachable modules (`repo.ts`, `reset.ts`,
 * `provider.tsx`) never pull React, Canvas, or charting dependencies into `background.js`.
 */

export const REWARDS_STATE_STORAGE_KEY = 'rewards_state:v1:mainnet';
export const REWARDS_PREFS_STORAGE_KEY = 'rewards_prefs:v1';
export const REWARDS_ARCHIVES_STORAGE_KEY = 'rewards_archives:v1:mainnet';
export const REWARDS_CURSORS_STORAGE_KEY = 'rewards_cursors:v1:mainnet';

export const REWARDS_KV_PURGE_KEYS: readonly string[] = [
  REWARDS_STATE_STORAGE_KEY,
  REWARDS_ARCHIVES_STORAGE_KEY,
  REWARDS_CURSORS_STORAGE_KEY
];

export const REWARDS_ALL_KV_KEYS: readonly string[] = [
  REWARDS_STATE_STORAGE_KEY,
  REWARDS_PREFS_STORAGE_KEY,
  REWARDS_ARCHIVES_STORAGE_KEY,
  REWARDS_CURSORS_STORAGE_KEY
];

export type RewardsVertical =
  | 'perps'
  | 'predictions'
  | 'pred-win'
  | 'swap'
  | 'earn-deposit'
  | 'earn-hold'
  | 'bridge-in'
  | 'bridge-out'
  | 'send'
  | 'miden-name'
  | 'arcade-gc'
  | 'legacy-badge';

export type RewardsTierId = 'starter' | 'bronze' | 'silver' | 'gold' | 'obsidian';

export type RewardsTab = 'overview' | 'quests' | 'tiers' | 'badges';

export type RewardsReceiptStatusReason =
  | 'credited'
  | 'below-floor'
  | 'daily-cap'
  | 'weekly-cap'
  | 'wash-penalty'
  | 'net-flow-zero'
  | 'bridge-out-zero'
  | 'duplicate-outcome'
  | 'roi-below-threshold'
  | 'unpriced-fail-closed';

export interface IRewardsReceipt {
  id: string;
  seasonId: string;
  accountId: string;
  vertical: RewardsVertical;
  settledAt: number;
  utcDay: string;
  utcWeek: string;
  notionalUsd: number;
  rawPoints: number;
  creditedPoints: number;
  penaltyFactor?: number;
  statusReason?: RewardsReceiptStatusReason;
  meta?: Record<string, string | number | boolean>;
}

export type QuestCategory = 'pioneer' | 'weekly' | 'seasonal' | 'ecosystem';

export type QuestActionTarget =
  | 'swap'
  | 'perps'
  | 'predictions'
  | 'earn'
  | 'bridge'
  | 'send'
  | 'arcade'
  | 'miden-name'
  | 'rewards';

export interface RewardsQuestProgress {
  id: string;
  category: QuestCategory;
  periodKey: string;
  titleKey: string;
  descriptionKey: string;
  titleParams?: Record<string, string | number>;
  descriptionParams?: Record<string, string | number>;
  points: number;
  current: number;
  target: number;
  completed: boolean;
  claimed: boolean;
  claimedAt?: number;
  actionTarget: QuestActionTarget;
  actionRoute: string;
}

export interface PendingRewardsActivity {
  id: string;
  vertical: RewardsVertical;
  startedAt: number;
  titleKey: string;
  notionalUsd?: number;
}

export interface DailyCategoryUsage {
  perps: number;
  predictions: number;
  swap: number;
  earnDeposit: number;
  bridgeIn: number;
}

export interface StreakState {
  currentWeeks: number;
  longestWeeks: number;
  lastActiveWeek: string | null;
  shieldsHeld: number;
  shieldsGrantedTiers: string[];
  activeDaysThisWeek: string[];
  multiplierBps: number;
  atRisk: boolean;
  weekEndsInMs: number;
}

export interface SeasonDefinition {
  id: string;
  number: number;
  startsAt: number;
  endsAt: number;
  isFinalWeek: boolean;
  carryoverEndsAt: number;
  isInCarryoverGrace: boolean;
}

export interface SeasonArchive {
  seasonId: string;
  seasonNumber: number;
  startsAt: number;
  endsAt: number;
  totalPoints: number;
  volumePoints: number;
  questPoints: number;
  bonusPoints: number;
  peakTierId: RewardsTierId;
  longestStreakWeeks: number;
  estimatedFeesSavedUsd: number;
  archivedAt: number;
}

export interface RewardsPersistedState {
  version: 1;
  seasonId: string;
  highWaterNowMs: number;
  totalPoints: number;
  receiptPoints: number;
  questPoints: number;
  tierId: RewardsTierId;
  feeTierId: RewardsTierId;
  carryoverTierId: RewardsTierId | null;
  streak: StreakState;
  claimedQuestKeys: Record<string, number>;
  shieldGrantedKeys: Record<string, number>;
  notifiedKeys: Record<string, number>;
  seasonEarnPeakUsd: number;
  estimatedFeesSavedUsd: number;
  dailyUsage: Record<string, DailyCategoryUsage>;
  legacyCreditGranted: boolean;
  legacyBadgesCredited: string[];
  pendingCount: number;
  updatedAt: number;
}

export interface RewardsPrefs {
  notificationsEnabled: boolean;
  lastViewedAt?: number;
  lastViewedSeasonId?: string;
  lastSeenRecapSeasonId?: string;
}

export interface BurnerFillCursor {
  lastFillTimeMs: number;
  updatedAt: number;
}

export type RewardsCursorsMap = Record<string, BurnerFillCursor>;

export interface RewardsEligibility {
  isMainnet: boolean;
  hasCustomOverride: boolean;
  swapAvailable: boolean;
  nearIntentsAvailable: boolean;
  earnAvailable: boolean;
  midenNameAvailable: boolean;
  arcadeGcAvailable: boolean;
  perpsTradeAvailable: boolean;
  perpsCloseOnly: boolean;
  predictionsTradeAvailable: boolean;
  predictionsCloseOnly: boolean;
  hasEvmKey: boolean;
  canBridgeIn: boolean;
  canSendExternal: boolean;
}

export interface VenueFeeTierSummary {
  venue: 'perps' | 'predictions';
  maxBuilderFeeBps: number;
  maxTenths: number;
  effectiveTenths: number;
  savedTenths: number;
  effectiveFeeBps: number;
  discountBps: number;
  discountActive: boolean;
  builderEnabled: boolean;
}

export interface RewardsRemoteSeasonOverride {
  id: string;
  number: number;
  startsAt: number;
  endsAt: number;
}

export interface RewardsRemoteConfig {
  enabled: boolean;
  season?: RewardsRemoteSeasonOverride;
  obsidianOmitsBuilder?: boolean;
}
