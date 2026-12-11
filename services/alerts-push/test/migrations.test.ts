/**
 * @jest-environment node
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { expect, it } from '@jest/globals';

const migrationDir = join(__dirname, '..', 'migrations');
const initialMigration = '0001_init.sql';

// The affected tables from the published e9913d4d migration, as recorded by an existing D1 database.
const legacySchema = `
  CREATE TABLE profiles (
    profile_id TEXT PRIMARY KEY, public_key TEXT NOT NULL UNIQUE,
    generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
    created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL
  );
  CREATE TABLE devices (
    profile_id TEXT NOT NULL, device_id TEXT NOT NULL, profile_generation INTEGER NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('ios', 'android', 'extension', 'desktop')),
    locale TEXT NOT NULL DEFAULT 'en', privacy_mode TEXT NOT NULL CHECK (privacy_mode IN ('private', 'rich')),
    e2ee_public_key TEXT NOT NULL, push_token TEXT, push_token_hash TEXT, quiet_hours_json TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (profile_id, device_id)
  );
  CREATE TABLE rules (
    profile_id TEXT NOT NULL, rule_id TEXT NOT NULL, kind TEXT NOT NULL, category TEXT NOT NULL,
    network TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'triggered', 'expired')),
    params_json TEXT NOT NULL, cooldown_sec INTEGER NOT NULL DEFAULT 300, expires_at INTEGER,
    snoozed_until INTEGER, armed INTEGER NOT NULL DEFAULT 1, last_fired_at INTEGER, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, PRIMARY KEY (profile_id, rule_id)
  );
  CREATE TABLE inbox_events (
    event_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, rule_id TEXT, kind TEXT NOT NULL,
    category TEXT NOT NULL, severity TEXT NOT NULL CHECK (severity IN ('silent', 'normal', 'caution', 'urgent')),
    redacted_title TEXT NOT NULL, redacted_body TEXT NOT NULL, route TEXT NOT NULL, e2ee_envelope TEXT,
    created_at INTEGER NOT NULL, expires_at INTEGER, acked_at INTEGER
  );
  CREATE TABLE cron_locks (lock_name TEXT PRIMARY KEY, locked_until INTEGER NOT NULL);
  CREATE INDEX rules_active_lookup ON rules (status, kind);
  CREATE INDEX inbox_profile_created ON inbox_events (profile_id, created_at DESC);
  CREATE INDEX inbox_expiry ON inbox_events (expires_at);
  CREATE INDEX devices_token_hash ON devices (push_token_hash);
`;

it('keeps the published initial migration unchanged', () => {
  const initial = readFileSync(join(migrationDir, initialMigration));
  expect(createHash('sha256').update(initial).digest('hex')).toBe(
    'a69727d132155ba7c6186fd4379d28796eddebca7564112381686b52d84911e9'
  );
});

it('upgrades the published alerts schema without losing existing rules or inbox acknowledgements', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(legacySchema);
    const params = '{"symbol":"BTC","direction":"above","targetPrice":"42"}';
    db.exec(`
      INSERT INTO profiles (profile_id, public_key, created_at, last_seen_at)
        VALUES ('p', 'public-key', 10, 20), ('other', 'other-public-key', 10, 20);
      INSERT INTO devices (profile_id, device_id, profile_generation, platform, privacy_mode, e2ee_public_key,
                           created_at, updated_at) VALUES
        ('p', 'one', 1, 'ios', 'private', 'public-key-one', 10, 20),
        ('p', 'two', 1, 'extension', 'private', 'public-key-two', 10, 20),
        ('other', 'three', 1, 'ios', 'private', 'public-key-three', 10, 20);
      INSERT INTO rules (profile_id, rule_id, kind, category, network, status, params_json, snoozed_until,
                         last_fired_at, created_at, updated_at)
        VALUES ('p', 'r', 'spot_price_target', 'prices', 'mainnet', 'paused', '${params}', 60, 15, 10, 20);
      INSERT INTO inbox_events (event_id, profile_id, rule_id, kind, category, severity, redacted_title, redacted_body,
                                route, created_at, acked_at)
        VALUES ('seen', 'p', 'r', 'spot_price_target', 'prices', 'normal', 'Seen', 'Old event', '/', 20, 30),
               ('unseen', 'p', 'r', 'spot_price_target', 'prices', 'normal', 'Unseen', 'New event', '/', 25, NULL);
    `);

    for (const migration of readdirSync(migrationDir).filter(file => file.endsWith('.sql')).sort()) {
      if (migration !== initialMigration) db.exec(readFileSync(join(migrationDir, migration), 'utf8'));
    }

    const columns = (table: string) =>
      db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name);
    expect({
      ruleColumns: columns('rules'),
      inboxColumns: columns('inbox_events'),
      lockColumns: columns('cron_locks'),
      schemaObjects: db.prepare('SELECT name FROM sqlite_schema').all().map(row => row.name)
    }).toEqual({
      ruleColumns: expect.arrayContaining([
        'account_ref',
        'owner_device_id',
        'reactivated_at',
        'client_rev',
        'synced_client_rev',
        'arm_rev',
        'client_updated_at'
      ]),
      inboxColumns: expect.arrayContaining([
        'rule_arm_rev', 'origin_network', 'account_ref', 'target_device_id', 'target_registration_id'
      ]),
      lockColumns: expect.arrayContaining(['lease_token']),
      schemaObjects: expect.arrayContaining(['inbox_event_acks', 'cron_progress', 'batch_assert', 'trg_batch_assert'])
    });

    expect(db.prepare('SELECT rule_id, status, params_json, snoozed_until, last_fired_at FROM rules').all()).toEqual([
      { rule_id: 'r', status: 'paused', params_json: params, snoozed_until: 60, last_fired_at: 15 }
    ]);
    expect(db.prepare('SELECT event_id, redacted_title FROM inbox_events ORDER BY event_id').all()).toEqual([
      { event_id: 'seen', redacted_title: 'Seen' },
      { event_id: 'unseen', redacted_title: 'Unseen' }
    ]);
    expect(
      db.prepare('SELECT profile_id, event_id, device_id, acked_at FROM inbox_event_acks ORDER BY device_id').all()
    ).toEqual([
      { profile_id: 'p', event_id: 'seen', device_id: 'one', acked_at: 30 },
      { profile_id: 'p', event_id: 'seen', device_id: 'two', acked_at: 30 }
    ]);
    const legacyOrigin = db.prepare(
      'SELECT origin_network, account_ref, target_device_id, target_registration_id FROM inbox_events WHERE event_id = ?'
    ).get('seen');
    expect(legacyOrigin).toEqual({
      origin_network: null, account_ref: null, target_device_id: null, target_registration_id: null
    });
    expect(db.prepare('SELECT account_ref FROM rules WHERE rule_id = ?').get('r')).toEqual({ account_ref: null });
    expect(columns('devices')).toEqual(expect.arrayContaining(['category_prefs_json', 'account_ref', 'origin_network']));
    expect(db.prepare('SELECT account_ref, origin_network FROM devices WHERE device_id = ?').get('one')).toEqual({
      account_ref: null,
      origin_network: null
    });
    expect(
      db.prepare('SELECT device_id, platform, category_prefs_json FROM devices ORDER BY device_id').all()
    ).toEqual([
      { device_id: 'one', platform: 'ios', category_prefs_json: null },
      { device_id: 'three', platform: 'ios', category_prefs_json: null },
      { device_id: 'two', platform: 'extension', category_prefs_json: null }
    ]);
    expect(() => db.exec("INSERT INTO batch_assert (code) VALUES ('stale batch')")).toThrow('stale batch');
  } finally {
    db.close();
  }
});
