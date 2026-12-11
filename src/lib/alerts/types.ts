import type { PerpsPlatform } from 'lib/remote-config/schema';

export type AlertRuleKind =
  | 'spot_price_target'
  | 'spot_pct_move_24h'
  | 'perps_price_target'
  | 'perps_pct_move_24h'
  | 'perps_margin_health'
  | 'perps_fill'
  | 'prediction_odds_target'
  | 'prediction_fill'
  | 'prediction_settlement'
  | 'one_click_settlement'
  | 'miden_notetag_wakeup';

export type AlertCategory = 'prices' | 'perps' | 'predictions' | 'wallet';

export type AlertSeverity = 'silent' | 'normal' | 'caution' | 'urgent';

export type AlertRuleStatus = 'active' | 'paused' | 'triggered' | 'expired';

/** Two user-facing lockscreen modes; remote position/note payloads ALWAYS remain redacted + E2EE. */
export type AlertPrivacyMode = 'private' | 'rich';

export type AlertActionId = 'tap' | 'trade' | 'add_margin' | 'close' | 'tpsl' | 'review' | 'snooze_24h' | 'claim';

export type AlertInboxKind =
  | 'price_target'
  | 'pct_move'
  | 'liquidation_caution'
  | 'liquidation_urgent'
  | 'perps_fill'
  | 'prediction_odds'
  | 'prediction_fill'
  | 'prediction_settled'
  | 'bridge_status'
  | 'wallet_note'
  | 'wallet_tx'
  | 'test_push';

export interface SpotPriceTargetParams {
  symbol: string;
  direction: 'above' | 'below';
  targetPrice: string;
  repeat?: boolean;
  tokenId?: string;
}

export interface SpotPctMoveParams {
  symbol: string;
  thresholdPct: number;
  direction: 'up' | 'down' | 'either';
  tokenId?: string;
}

export interface PerpsPriceTargetParams {
  coin: string;
  direction: 'above' | 'below';
  targetPrice: string;
  priceBasis?: 'mark' | 'mid' | 'oracle';
  repeat?: boolean;
}

export interface PerpsPctMoveParams {
  coin: string;
  thresholdPct: number;
  direction: 'up' | 'down' | 'either';
}

export interface PerpsMarginHealthParams {
  burnerAddress: string;
  coins?: string[];
  cautionDistancePct?: number;
  urgentDistancePct?: number;
}

export interface PerpsFillParams {
  burnerAddress: string;
  coins?: string[];
}

export interface PredictionOddsTargetParams {
  venue: 'hyperliquid-hip4';
  outcomeId: number;
  eventId?: number;
  title?: string;
  side: 0 | 1;
  direction: 'above' | 'below';
  targetProbability: string;
  repeat?: boolean;
}

export interface PredictionFillParams {
  venue: 'hyperliquid-hip4';
  burnerAddress: string;
}

export interface PredictionSettlementParams {
  venue: 'hyperliquid-hip4';
  outcomeIds?: number[];
  burnerAddress?: string;
}

export interface OneClickSettlementParams {
  depositAddress: string;
  depositMemo?: string;
  rowId?: string;
  notifyOn?: Array<'PROCESSING' | 'SUCCESS' | 'REFUNDED' | 'FAILED'>;
}

export interface MidenNoteTagWakeupParams {
  prefix: number;
  bitLength: number;
}

export type AlertRuleParamsByKind = {
  spot_price_target: SpotPriceTargetParams;
  spot_pct_move_24h: SpotPctMoveParams;
  perps_price_target: PerpsPriceTargetParams;
  perps_pct_move_24h: PerpsPctMoveParams;
  perps_margin_health: PerpsMarginHealthParams;
  perps_fill: PerpsFillParams;
  prediction_odds_target: PredictionOddsTargetParams;
  prediction_fill: PredictionFillParams;
  prediction_settlement: PredictionSettlementParams;
  one_click_settlement: OneClickSettlementParams;
  miden_notetag_wakeup: MidenNoteTagWakeupParams;
};

export interface AlertRuleBase<K extends AlertRuleKind = AlertRuleKind> {
  id: string;
  remoteRuleId?: string;
  kind: K;
  category: AlertCategory;
  network: string;
  accountPublicKey?: string;
  status: AlertRuleStatus;
  params: AlertRuleParamsByKind[K];
  cooldownSec: number;
  expiresAt?: number;
  snoozedUntilMs?: number;
  lastTriggeredAt?: number;
  lastEvaluatedAt?: number;
  lastObservedPrice?: number;
  reactivatedAt?: number;
  clientRevision?: number;
  armRevision?: number;
  editedAt?: number;
  triggerCount: number;
  createdAt: number;
  updatedAt: number;
}

export type AlertRule = {
  [K in AlertRuleKind]: AlertRuleBase<K>;
}[AlertRuleKind];

export interface AlertPrimaryAction {
  id: AlertActionId;
  labelKey: string;
  fallbackLabel: string;
  route: string;
}

export interface AlertInboxItem {
  id: string;
  notificationId: number;
  dedupKey: string;
  ruleId?: string;
  ruleArmRev?: number;
  /** Local trading address proven by an unlocked inbox item or decrypted remote detail. Never a route or OS field. */
  burnerAddress?: string;
  kind: AlertInboxKind;
  category: AlertCategory;
  severity: AlertSeverity;
  accountPublicKey?: string;
  network: string;
  /** Lockscreen-safe copy: NEVER contains $, balances, sizes, PnL, addresses, or market titles. */
  redactedTitle: string;
  redactedBody: string;
  /** Unlocked in-app copy (and opt-in rich preview for public market alerts). */
  detailedTitle: string;
  detailedBody: string;
  route: string;
  primaryAction?: AlertPrimaryAction;
  createdAt: number;
  remoteEventTimeUnknown?: true;
  readAt?: number;
}

export interface AlertQuietHours {
  enabled: boolean;
  startMin: number;
  endMin: number;
  allowUrgent: boolean;
  timezone: string;
}

export interface AlertPreferences {
  enabled: boolean;
  remotePushOptIn: boolean;
  burnerWatchOptIn: boolean;
  noteTagWakeupOptIn: boolean;
  privacyMode: AlertPrivacyMode;
  focusMuteUntilMs: number | null;
  quietHours: AlertQuietHours;
  categories: Record<AlertCategory, boolean>;
}

export interface AlertDispatchInput {
  entityKey: string;
  dedupKey: string;
  ruleId?: string;
  /** Local trading address for a margin alert. Kept off the route, title, and body. */
  burnerAddress?: string;
  kind: AlertInboxKind;
  category: AlertCategory;
  severity: AlertSeverity;
  accountPublicKey?: string;
  network: string;
  redactedTitle: string;
  redactedBody: string;
  detailedTitle: string;
  detailedBody: string;
  route: string;
  primaryAction?: AlertPrimaryAction;
  bypassCooldown?: boolean;
  bypassQuietHours?: boolean;
  cooldownMs?: number;
  /** Public-ticker price/odds alerts contain no holdings; position/note alerts stay E2EE on push. */
  isPublicMarketAlert?: boolean;
}

export interface PendingAlertDeepLink {
  route: string;
  accountPublicKey?: string;
  alertId?: string;
  createdAt: number;
}

export type AlertPlatformName = PerpsPlatform;
