ALTER TABLE rules ADD COLUMN owner_device_id TEXT;
ALTER TABLE rules ADD COLUMN reactivated_at INTEGER;
CREATE INDEX rules_owner_device ON rules (profile_id, owner_device_id);

CREATE TABLE inbox_event_acks (
  profile_id TEXT NOT NULL,
  event_id   TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  acked_at   INTEGER NOT NULL,
  PRIMARY KEY (profile_id, event_id, device_id)
);
CREATE INDEX inbox_event_acks_device ON inbox_event_acks (profile_id, device_id, event_id);

INSERT INTO inbox_event_acks (profile_id, event_id, device_id, acked_at)
SELECT e.profile_id, e.event_id, d.device_id, e.acked_at
FROM inbox_events e
JOIN devices d ON d.profile_id = e.profile_id
WHERE e.acked_at IS NOT NULL;

ALTER TABLE cron_locks ADD COLUMN lease_token TEXT NOT NULL DEFAULT '';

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

ALTER TABLE devices ADD COLUMN registration_id TEXT;

CREATE TABLE rule_snapshot_revisions (
  profile_id         TEXT NOT NULL,
  profile_generation INTEGER NOT NULL,
  device_id          TEXT NOT NULL,
  snapshot_rev       INTEGER NOT NULL,
  PRIMARY KEY (profile_id, profile_generation, device_id)
);

CREATE TABLE rule_delete_revisions (
  profile_id         TEXT NOT NULL,
  profile_generation INTEGER NOT NULL,
  rule_id            TEXT NOT NULL,
  client_rev         INTEGER NOT NULL,
  PRIMARY KEY (profile_id, profile_generation, rule_id)
);
