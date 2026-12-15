/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { isDashboardRequest } from '../src/admin/gate';
import {
  ConfigError,
  GOOGLE_OIDC,
  adminOriginKind,
  isGoogleClientId,
  isSessionSecret,
  parseAdminAccess,
  parseAdminAuth
} from '../src/config';
import type { Env } from '../src/types';

const TEAM = 'https://miden-test.cloudflareaccess.com';
const AUD = 'ab'.repeat(32);
const CLIENT_ID = '123456789012-abcdef0123456789.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-not-a-real-secret';
const SESSION_SECRET = '0123456789abcdef'.repeat(4);
const ORIGIN = 'https://relay-admin.example';

const ACCESS_ENV: Env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ADMIN_EMAIL_DOMAIN: 'miden.team' };
const GOOGLE_ENV: Env = {
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
  ADMIN_SESSION_SECRET: SESSION_SECRET,
  ADMIN_ORIGIN: ORIGIN,
  ADMIN_EMAIL_DOMAIN: 'miden.team'
};

/** GOOGLE_ENV with one variable set to the value. */
function withVar(name: string, value: string): Env {
  const env: Env = { ...GOOGLE_ENV };
  Reflect.set(env, name, value);
  return env;
}

/** The ConfigError of a parse, or a test failure when the parse does not throw one. */
function configError(env: Env): ConfigError {
  try {
    parseAdminAuth(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error('The parse did not throw.');
}

describe('parseAdminAuth', () => {
  it('is off with no dashboard variable, and with empty variables', () => {
    expect(parseAdminAuth({})).toBeNull();
    expect(parseAdminAuth({ GAS_MODE: 'sponsor', RELAY_CONFIG: '{}' })).toBeNull();
    const empty: Env = {
      ACCESS_TEAM_DOMAIN: '',
      ACCESS_AUD: '',
      ADMIN_EMAIL_DOMAIN: '',
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      ADMIN_SESSION_SECRET: '',
      ADMIN_ORIGIN: '',
      GOOGLE_OIDC_BASE: ''
    };
    expect(parseAdminAuth(empty)).toBeNull();
  });

  it('gives the access provider for the three Access variables', () => {
    expect(parseAdminAuth(ACCESS_ENV)).toEqual({
      provider: 'access',
      teamDomain: TEAM,
      audience: AUD,
      emailDomain: 'miden.team'
    });
    // The deploy scripts still call parseAdminAccess.
    expect(parseAdminAccess(ACCESS_ENV)).toEqual({ teamDomain: TEAM, audience: AUD, emailDomain: 'miden.team' });
  });

  it('gives the google provider with the endpoints of Google', () => {
    const auth = parseAdminAuth(GOOGLE_ENV);
    expect(auth).toEqual({
      provider: 'google',
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      sessionSecret: Uint8Array.from(Buffer.from(SESSION_SECRET, 'hex')),
      emailDomain: 'miden.team',
      origin: ORIGIN,
      redirectUri: `${ORIGIN}/admin/auth/callback`,
      loopback: false,
      oidc: GOOGLE_OIDC
    });
    expect(GOOGLE_OIDC).toEqual({
      authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
      token: 'https://oauth2.googleapis.com/token',
      certs: 'https://www.googleapis.com/oauth2/v3/certs',
      issuers: ['https://accounts.google.com', 'accounts.google.com']
    });
  });

  it('accepts an upper-case session secret and an https origin with a port', () => {
    const auth = parseAdminAuth({
      ...GOOGLE_ENV,
      ADMIN_SESSION_SECRET: 'AB'.repeat(32),
      ADMIN_ORIGIN: 'https://relay-admin.example:8443'
    });
    expect(auth?.provider).toBe('google');
    if (auth?.provider !== 'google') return;
    expect([...auth.sessionSecret]).toEqual(new Array(32).fill(0xab));
    expect(auth.redirectUri).toBe('https://relay-admin.example:8443/admin/auth/callback');
  });

  it('gives the local endpoints of GOOGLE_OIDC_BASE with a loopback ADMIN_ORIGIN', () => {
    const base = 'http://127.0.0.1:8792';
    const auth = parseAdminAuth({ ...GOOGLE_ENV, ADMIN_ORIGIN: 'http://127.0.0.1:8789', GOOGLE_OIDC_BASE: base });
    expect(auth).toMatchObject({
      provider: 'google',
      origin: 'http://127.0.0.1:8789',
      redirectUri: 'http://127.0.0.1:8789/admin/auth/callback',
      loopback: true,
      oidc: { authorize: `${base}/authorize`, token: `${base}/token`, certs: `${base}/certs`, issuers: [base] }
    });
    const localhost = parseAdminAuth({
      ...GOOGLE_ENV,
      ADMIN_ORIGIN: 'http://localhost:8789',
      GOOGLE_OIDC_BASE: 'http://localhost:8792'
    });
    expect(localhost).toMatchObject({ loopback: true, oidc: { issuers: ['http://localhost:8792'] } });
  });

  it('accepts a loopback ADMIN_ORIGIN with real Google, for a local test of the real sign-in', () => {
    expect(parseAdminAuth({ ...GOOGLE_ENV, ADMIN_ORIGIN: 'http://localhost:8789' })).toMatchObject({
      loopback: true,
      oidc: GOOGLE_OIDC
    });
  });

  it.each(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'ADMIN_SESSION_SECRET', 'ADMIN_ORIGIN', 'ADMIN_EMAIL_DOMAIN'])(
    'refuses the google provider without %s',
    name => {
      const error = configError(withVar(name, ''));
      expect(error.message).toContain(name);
    }
  );

  it('refuses only GOOGLE_OIDC_BASE', () => {
    expect(configError({ GOOGLE_OIDC_BASE: 'http://127.0.0.1:8792' }).message).toContain('GOOGLE_CLIENT_ID');
  });

  it.each<[string, Env]>([
    ['only the AUD', { ACCESS_AUD: AUD }],
    ['no team domain', { ACCESS_AUD: AUD, ADMIN_EMAIL_DOMAIN: 'miden.team' }],
    ['no email domain', { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }]
  ])('refuses a partial access provider: %s', (_name, env) => {
    expect(configError(env).message).toContain('ACCESS_TEAM_DOMAIN');
  });

  it('refuses ADMIN_EMAIL_DOMAIN alone', () => {
    expect(configError({ ADMIN_EMAIL_DOMAIN: 'miden.team' }).message).toContain('ADMIN_EMAIL_DOMAIN');
  });

  it.each<[string, Env]>([
    ['all variables of both', { ...ACCESS_ENV, ...GOOGLE_ENV }],
    ['google with a team domain', { ...GOOGLE_ENV, ACCESS_TEAM_DOMAIN: TEAM }],
    ['google with an AUD', { ...GOOGLE_ENV, ACCESS_AUD: AUD }],
    ['access with a session secret', { ...ACCESS_ENV, ADMIN_SESSION_SECRET: SESSION_SECRET }],
    ['access with an origin', { ...ACCESS_ENV, ADMIN_ORIGIN: ORIGIN }],
    ['access with a client id', { ...ACCESS_ENV, GOOGLE_CLIENT_ID: CLIENT_ID }],
    ['access with GOOGLE_OIDC_BASE', { ...ACCESS_ENV, GOOGLE_OIDC_BASE: 'http://127.0.0.1:8792' }]
  ])('refuses the variables of both providers: %s', (_name, env) => {
    expect(configError(env).message).toContain('one dashboard provider only');
  });

  it.each([
    'https://relay-admin.example/',
    'https://relay-admin.example/admin',
    'https://relay-admin.example?x=1',
    'https://Relay-Admin.example',
    'https://relay-admin.example:443',
    'https://user:pass@relay-admin.example',
    'http://relay-admin.example',
    'http://127.0.0.1',
    'http://10.0.0.1:8789',
    'http://[::1]:8789',
    'ftp://relay-admin.example',
    'relay-admin.example',
    'not a url'
  ])('refuses the ADMIN_ORIGIN %s', origin => {
    const error = configError({ ...GOOGLE_ENV, ADMIN_ORIGIN: origin });
    expect(error.message).toContain('ADMIN_ORIGIN');
  });

  it.each<[string, string]>([
    ['GOOGLE_CLIENT_ID', 'abc'],
    ['GOOGLE_CLIENT_ID', '123.apps.googleusercontent.com.evil.example'],
    ['GOOGLE_CLIENT_ID', 'ABC.apps.googleusercontent.com'],
    ['GOOGLE_CLIENT_SECRET', 'two words'],
    ['GOOGLE_CLIENT_SECRET', 'x'.repeat(257)],
    ['ADMIN_SESSION_SECRET', 'ab'.repeat(31)],
    ['ADMIN_SESSION_SECRET', `${'ab'.repeat(31)}zz`],
    ['ADMIN_SESSION_SECRET', `0x${'ab'.repeat(31)}`],
    ['ADMIN_EMAIL_DOMAIN', '@miden.team'],
    ['ADMIN_EMAIL_DOMAIN', 'Miden.Team']
  ])('refuses a bad %s, and does not show the value', (name, value) => {
    const error = configError(withVar(name, value));
    expect(error.message).toContain(name);
    expect(error.message).not.toContain(value);
  });

  it.each<[string, Env]>([
    ['an https ADMIN_ORIGIN', { GOOGLE_OIDC_BASE: 'http://127.0.0.1:8792' }],
    ['a base on another host', { ADMIN_ORIGIN: 'http://127.0.0.1:8789', GOOGLE_OIDC_BASE: 'http://evil.example:8792' }],
    ['an https base', { ADMIN_ORIGIN: 'http://127.0.0.1:8789', GOOGLE_OIDC_BASE: 'https://127.0.0.1:8792' }],
    ['a base with a path', { ADMIN_ORIGIN: 'http://127.0.0.1:8789', GOOGLE_OIDC_BASE: 'http://127.0.0.1:8792/x' }],
    ['a base with a slash', { ADMIN_ORIGIN: 'http://127.0.0.1:8789', GOOGLE_OIDC_BASE: 'http://127.0.0.1:8792/' }],
    ['a base without a port', { ADMIN_ORIGIN: 'http://127.0.0.1:8789', GOOGLE_OIDC_BASE: 'http://127.0.0.1' }],
    ['a base that is not a URL', { ADMIN_ORIGIN: 'http://127.0.0.1:8789', GOOGLE_OIDC_BASE: 'local' }]
  ])('refuses GOOGLE_OIDC_BASE with %s', (_name, vars) => {
    expect(configError({ ...GOOGLE_ENV, ...vars }).message).toContain('GOOGLE_OIDC_BASE');
  });

  it('never shows the client secret or the session secret in a message', () => {
    for (const env of [
      { ...GOOGLE_ENV, ADMIN_ORIGIN: 'bad' },
      { ...GOOGLE_ENV, ACCESS_AUD: AUD },
      { ...GOOGLE_ENV, GOOGLE_CLIENT_ID: '' }
    ]) {
      const { message } = configError(env);
      expect(message).not.toContain(CLIENT_SECRET);
      expect(message).not.toContain(SESSION_SECRET);
    }
  });
});

describe('the helpers of the deploy scripts', () => {
  it('names the kind of an ADMIN_ORIGIN', () => {
    expect(adminOriginKind(ORIGIN)).toBe('https');
    expect(adminOriginKind('https://miden-evm-relay.example.workers.dev')).toBe('https');
    expect(adminOriginKind('http://127.0.0.1:8789')).toBe('local');
    expect(adminOriginKind('http://localhost:8789')).toBe('local');
    expect(adminOriginKind(`${ORIGIN}/`)).toBeNull();
    expect(adminOriginKind('http://relay-admin.example')).toBeNull();
  });

  it('checks a client id and a session secret', () => {
    expect(isGoogleClientId(CLIENT_ID)).toBe(true);
    expect(isGoogleClientId('local-dev.apps.googleusercontent.com')).toBe(true);
    expect(isGoogleClientId('apps.googleusercontent.com')).toBe(false);
    expect(isSessionSecret(SESSION_SECRET)).toBe(true);
    expect(isSessionSecret('ab'.repeat(33))).toBe(false);
  });
});

describe('isDashboardRequest', () => {
  it('sends /admin paths to the gate for each provider and for a bad set, and never other paths', () => {
    expect(isDashboardRequest('/admin', GOOGLE_ENV)).toBe(true);
    expect(isDashboardRequest('/admin/auth/login', GOOGLE_ENV)).toBe(true);
    expect(isDashboardRequest('/admin/', ACCESS_ENV)).toBe(true);
    expect(isDashboardRequest('/admin/', { ...GOOGLE_ENV, ACCESS_AUD: AUD })).toBe(true);
    expect(isDashboardRequest('/admin/', {})).toBe(false);
    expect(isDashboardRequest('/administrator', GOOGLE_ENV)).toBe(false);
    expect(isDashboardRequest('/v1/chains', GOOGLE_ENV)).toBe(false);
  });
});
