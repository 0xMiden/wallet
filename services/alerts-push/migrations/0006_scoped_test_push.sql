ALTER TABLE devices ADD COLUMN account_ref TEXT;
ALTER TABLE devices ADD COLUMN origin_network TEXT;
ALTER TABLE inbox_events ADD COLUMN target_device_id TEXT;
ALTER TABLE inbox_events ADD COLUMN target_registration_id TEXT;
