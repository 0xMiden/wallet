-- Schema for Bread Alerts Push Service (Cloudflare D1)
-- Every profile is identified solely by its domain-separated secp256k1 alerts public key.
-- Every query checks profile_id AND profile_generation from the verified JWT.

CREATE TABLE profiles (
  profile_id   TEXT PRIMARY KEY,
  public_key   TEXT NOT NULL UNIQUE,
  generation   INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE auth_nonces (
  public_key TEXT NOT NULL,
  nonce      TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (public_key, nonce)
);
CREATE INDEX auth_nonces_expiry ON auth_nonces (expires_at);

CREATE TABLE devices (
  profile_id         TEXT NOT NULL,
  device_id          TEXT NOT NULL,
  profile_generation INTEGER NOT NULL,
  platform           TEXT NOT NULL CHECK (platform IN ('ios', 'android', 'extension', 'desktop')),
  locale             TEXT NOT NULL DEFAULT 'en',
  privacy_mode       TEXT NOT NULL CHECK (privacy_mode IN ('private', 'rich')),
  e2ee_public_key    TEXT NOT NULL,
  push_token         TEXT,
  push_token_hash    TEXT,
  quiet_hours_json   TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  PRIMARY KEY (profile_id, device_id)
);
CREATE INDEX devices_token_hash ON devices (push_token_hash);

CREATE TABLE rules (
  profile_id      TEXT NOT NULL,
  rule_id         TEXT NOT NULL,
  kind            TEXT NOT NULL,
  category        TEXT NOT NULL,
  network         TEXT NOT NULL,
  owner_device_id TEXT,
  status          TEXT NOT NULL CHECK (status IN ('active', 'paused', 'triggered', 'expired')),
  params_json     TEXT NOT NULL,
  cooldown_sec    INTEGER NOT NULL DEFAULT 300,
  expires_at      INTEGER,
  snoozed_until   INTEGER,
  armed           INTEGER NOT NULL DEFAULT 1,
  last_fired_at   INTEGER,
  reactivated_at  INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (profile_id, rule_id)
);
CREATE INDEX rules_active_lookup ON rules (status, kind);
CREATE INDEX rules_owner_device ON rules (profile_id, owner_device_id);

CREATE TABLE inbox_events (
  event_id        TEXT PRIMARY KEY,
  profile_id      TEXT NOT NULL,
  rule_id         TEXT,
  kind            TEXT NOT NULL,
  category        TEXT NOT NULL,
  severity        TEXT NOT NULL CHECK (severity IN ('silent', 'normal', 'caution', 'urgent')),
  redacted_title  TEXT NOT NULL,
  redacted_body   TEXT NOT NULL,
  route           TEXT NOT NULL,
  e2ee_envelope   TEXT,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER
);
CREATE INDEX inbox_profile_created ON inbox_events (profile_id, created_at DESC);
CREATE INDEX inbox_expiry ON inbox_events (expires_at);

CREATE TABLE inbox_event_acks (
  profile_id      TEXT NOT NULL,
  event_id        TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  acked_at        INTEGER NOT NULL,
  PRIMARY KEY (profile_id, event_id, device_id)
);
CREATE INDEX inbox_event_acks_device ON inbox_event_acks (profile_id, device_id, event_id);

CREATE TABLE deliveries (
  delivery_key TEXT PRIMARY KEY,
  profile_id   TEXT NOT NULL,
  rule_id      TEXT,
  severity     TEXT NOT NULL,
  delivered_at INTEGER NOT NULL,
  expires_at   INTEGER
);
CREATE INDEX deliveries_expiry ON deliveries (expires_at);

CREATE TABLE rate_limits (
  bucket     TEXT PRIMARY KEY,
  count      INTEGER NOT NULL,
  reset_at   INTEGER NOT NULL
);
CREATE INDEX rate_limits_expiry ON rate_limits (reset_at);

CREATE TABLE cron_locks (
  lock_name    TEXT PRIMARY KEY,
  locked_until INTEGER NOT NULL,
  lease_token  TEXT NOT NULL
);

CREATE TABLE cron_progress (
  job_name          TEXT PRIMARY KEY,
  cursor_profile_id TEXT NOT NULL,
  cursor_rule_id    TEXT NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE batch_assert (
  code TEXT NOT NULL
);
CREATE TRIGGER trg_batch_assert BEFORE INSERT ON batch_assert
BEGIN
  SELECT RAISE(ABORT, NEW.code);
END;
