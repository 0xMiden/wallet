ALTER TABLE rules ADD COLUMN client_rev INTEGER;
ALTER TABLE rules ADD COLUMN synced_client_rev INTEGER;
ALTER TABLE rules ADD COLUMN arm_rev INTEGER;
ALTER TABLE rules ADD COLUMN client_updated_at INTEGER;
ALTER TABLE inbox_events ADD COLUMN rule_arm_rev INTEGER;
