/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { ADMIN_ORIGIN, CLIENT_ID, CLIENT_SECRET, GOOGLE_VARS, SESSION_SECRET } from './admin-auth-fakes';
import { ConfigError, parseAdminAuth } from '../src/config';
import type { Env } from '../src/types';

/** GOOGLE_VARS with one variable set to the value. */
function withVar(name: string, value: string): Env {
  const env: Env = { ...GOOGLE_VARS };
  Reflect.set(env, name, value);
  return env;
}

/** The message of the ConfigError of a parse. Each message must hold no secret. */
function configError(env: Env): string {
  try {
    parseAdminAuth(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    expect(error.message).not.toContain(CLIENT_SECRET);
    expect(error.message).not.toContain(SESSION_SECRET);
    return error.message;
  }
  throw new Error('The parse did not throw.');
}

describe('parseAdminAuth', () => {
  it('is off with no dashboard variable, and with empty variables', () => {
    expect(parseAdminAuth({ GAS_MODE: 'sponsor', RELAY_CONFIG: '{}' })).toBeNull();
    const empty: Env = {
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      ADMIN_SESSION_SECRET: '',
      ADMIN_ORIGIN: '',
      ADMIN_EMAIL_DOMAIN: ''
    };
    expect(parseAdminAuth(empty)).toBeNull();
  });

  it('gives the sign-in settings, for a deployed origin and for a loopback origin', () => {
    const settings = {
      provider: 'google',
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      sessionSecret: Uint8Array.from(Buffer.from(SESSION_SECRET, 'hex')),
      emailDomain: 'miden.team'
    };
    expect(parseAdminAuth(GOOGLE_VARS)).toEqual({
      ...settings,
      origin: ADMIN_ORIGIN,
      redirectUri: `${ADMIN_ORIGIN}/admin/auth/callback`,
      loopback: false
    });
    for (const origin of ['http://127.0.0.1:8789', 'http://localhost:8789']) {
      expect(parseAdminAuth(withVar('ADMIN_ORIGIN', origin))).toEqual({
        ...settings,
        origin,
        redirectUri: `${origin}/admin/auth/callback`,
        loopback: true
      });
    }
  });

  it.each(Object.keys(GOOGLE_VARS))('refuses the google provider without %s', name => {
    expect(configError(withVar(name, ''))).toContain(name);
    // One variable alone is a partial set too, not "off".
    const alone: Env = {};
    Reflect.set(alone, name, Reflect.get(GOOGLE_VARS, name));
    expect(configError(alone)).toContain(name);
  });

  it.each([
    `${ADMIN_ORIGIN}/`,
    'https://user:pass@relay-admin.test',
    'http://relay-admin.test',
    'http://10.0.0.1:8789',
    'not a url'
  ])('refuses the ADMIN_ORIGIN %s', origin => {
    expect(configError(withVar('ADMIN_ORIGIN', origin))).toContain('ADMIN_ORIGIN');
  });

  it.each([
    ['GOOGLE_CLIENT_ID', '123.apps.googleusercontent.com.evil.example'],
    ['GOOGLE_CLIENT_SECRET', 'two words'],
    ['ADMIN_SESSION_SECRET', 'ab'.repeat(31)],
    ['ADMIN_EMAIL_DOMAIN', '@miden.team']
  ])('refuses a bad %s, and does not show the value', (name, value) => {
    const message = configError(withVar(name, value));
    expect(message).toContain(name);
    expect(message).not.toContain(value);
  });
});
