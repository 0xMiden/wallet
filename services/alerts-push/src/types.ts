export type PlatformKind = 'ios' | 'android' | 'extension' | 'desktop';
export type PrivacyMode = 'private' | 'rich';
export type AlertSeverity = 'silent' | 'normal' | 'caution' | 'urgent';

export type RuleKind =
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

export type RuleStatus = 'active' | 'paused' | 'triggered' | 'expired';

export interface Env {
  DB: D1Database;
  JWT_SECRET?: string;
  ALERTS_ALLOW_INTERNAL_EVAL?: string;
  ALERTS_ALLOW_LOCALHOST_CORS?: string;
  INTERNAL_EVAL_TOKEN?: string;
  APNS_USE_SANDBOX?: string;
  APNS_BUNDLE_ID?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_PRIVATE_KEY_PEM?: string;
  FCM_PROJECT_ID?: string;
  FCM_SERVICE_ACCOUNT_JSON?: string;
  FCM_STS?: Pick<Fetcher, 'fetch'>;
  FCM_WIF_AUDIENCE?: string;
  FCM_WIF_TRUST_CHAIN?: string;
  FCM_WIF_SERVICE_ACCOUNT?: string;
  ONE_CLICK_API_URL?: string;
  MIDEN_NOTE_TAG_API_URL?: string;
  ALLOWED_ORIGINS?: string;
  REVISION?: string;
}

export interface AuthContext {
  profileId: string;
  generation: number;
}

export interface QuietHoursConfig {
  enabled: boolean;
  startMin: number;
  endMin: number;
  allowUrgent: boolean;
  timezone: string;
}

/** Explicit per-category opt-outs. A missing key stays enabled. Null storage means the legacy default, all enabled. */
export interface DeviceCategoryPrefs {
  prices?: boolean;
  perps?: boolean;
  predictions?: boolean;
  wallet?: boolean;
}

export interface DeviceRecord {
  profile_id: string;
  device_id: string;
  profile_generation: number;
  platform: PlatformKind;
  locale: string;
  privacy_mode: PrivacyMode;
  e2ee_public_key: string;
  push_token: string | null;
  push_token_hash: string | null;
  quiet_hours_json: string | null;
  category_prefs_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface RuleRecord {
  profile_id: string;
  rule_id: string;
  kind: RuleKind;
  category: string;
  network: string;
  owner_device_id: string | null;
  status: RuleStatus;
  params_json: string;
  cooldown_sec: number;
  expires_at: number | null;
  snoozed_until: number | null;
  armed: number;
  last_fired_at: number | null;
  reactivated_at: number | null;
  client_rev?: number | null;
  arm_rev?: number | null;
  client_updated_at?: number | null;
  account_ref?: string | null;
  created_at: number;
  updated_at: number;
}

export interface InboxEventRecord {
  event_id: string;
  profile_id: string;
  rule_id: string | null;
  rule_arm_rev?: number | null;
  kind: string;
  category: string;
  severity: AlertSeverity;
  redacted_title: string;
  redacted_body: string;
  route: string;
  e2ee_envelope: string | null;
  origin_network?: string | null;
  account_ref?: string | null;
  created_at: number;
  expires_at: number | null;
}

export interface ValidatedRuleInput {
  id: string;
  kind: RuleKind;
  category: 'prices' | 'perps' | 'predictions' | 'wallet';
  network: string;
  status: RuleStatus;
  params: Record<string, unknown>;
  cooldownSec: number;
  expiresAt?: number;
  snoozedUntilMs?: number;
  reactivatedAt?: number;
  clientRevision?: number;
  armRevision?: number;
  accountRef?: string;
  updatedAt: number;
}
