/**
 * @jest-environment node
 */
import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import {
  ACCESS_TOKEN_HEADER,
  AccessKeys,
  CERTS_PATH,
  CLOCK_SKEW_SECONDS,
  KEYS_REFRESH_INTERVAL_MS,
  KEYS_TTL_MS,
  operatorEmail,
  verifyAccess,
  type KeysFetcher
} from '../src/admin/access';
import type { AdminAccessConfig } from '../src/config';
import { ApiError } from '../src/errors';

const TEAM = 'https://miden-test.cloudflareaccess.com';
const AUD = 'ab'.repeat(32);
const ACCESS: AdminAccessConfig = { teamDomain: TEAM, audience: AUD, emailDomain: 'miden.team' };
const NOW_MS = 1_700_000_000_000;
const NOW = NOW_MS / 1000;
const RSA = {
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256'
};
const encoder = new TextEncoder();

interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  /** The JWKS entry of the public key. */
  jwk: Record<string, unknown>;
}

async function signingKey(kid: string): Promise<SigningKey> {
  const pair = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('No key pair.');
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (exported instanceof ArrayBuffer) throw new Error('No JWK.');
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: { kid, kty: 'RSA', alg: 'RS256', use: 'sig', n: exported.n, e: exported.e }
  };
}

const base64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const part = (value: unknown): string => base64Url(encoder.encode(JSON.stringify(value)));

/** A compact JWT of the header and the payload, signed with the private key. */
async function sign(privateKey: CryptoKey, header: object, payload: object): Promise<string> {
  const input = `${part(header)}.${part(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, encoder.encode(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: TEAM,
    aud: [AUD],
    email: 'operator@miden.team',
    iat: NOW - 10,
    nbf: NOW - 10,
    exp: NOW + 600,
    sub: 'user-id',
    ...overrides
  };
}

/** A certs endpoint in memory. It records each read. */
class FakeCerts {
  readonly reads: { url: string; init: RequestInit }[] = [];
  keys: Record<string, unknown>[] = [];
  status = 200;
  error: Error | null = null;

  readonly fetch: KeysFetcher = async (url, init) => {
    this.reads.push({ url, init });
    if (this.error !== null) throw this.error;
    return Response.json({ keys: this.keys, public_cert: { kid: 'x', cert: 'y' } }, { status: this.status });
  };
}

let primary: SigningKey;
let rotated: SigningKey;
let stranger: SigningKey;
let clock = NOW_MS;

beforeAll(async () => {
  [primary, rotated, stranger] = await Promise.all([signingKey('key-1'), signingKey('key-2'), signingKey('key-1')]);
});

afterEach(() => {
  clock = NOW_MS;
  jest.restoreAllMocks();
});

function setup(keys: SigningKey[] = [primary]): { certs: FakeCerts; keys: AccessKeys } {
  const certs = new FakeCerts();
  certs.keys = keys.map(key => key.jwk);
  return { certs, keys: new AccessKeys(certs.fetch, () => clock) };
}

function requestWith(token: string | null): Request {
  const headers: Record<string, string> = {};
  if (token !== null) headers[ACCESS_TOKEN_HEADER] = token;
  return new Request('https://relay-admin.test/admin/api/overview', { headers });
}

const header = (kid = primary.kid, extra: Record<string, unknown> = {}) => ({
  alg: 'RS256',
  kid,
  typ: 'JWT',
  ...extra
});

async function check(token: string | null, keys: AccessKeys): Promise<string> {
  return (await verifyAccess(requestWith(token), ACCESS, keys, () => clock)).email;
}

async function expectRefusal(promise: Promise<unknown>, status: number, code: string): Promise<void> {
  const error: unknown = await promise.then(
    () => null,
    (reason: unknown) => reason
  );
  expect(error).toBeInstanceOf(ApiError);
  if (!(error instanceof ApiError)) return;
  expect([error.status, error.code]).toEqual([status, code]);
}

describe('verifyAccess', () => {
  it('accepts a valid token and returns the email in lower case', async () => {
    const { certs, keys } = setup();
    const token = await sign(primary.privateKey, header(), claims({ email: 'Operator@Miden.Team' }));
    await expect(check(token, keys)).resolves.toBe('operator@miden.team');
    expect(certs.reads).toHaveLength(1);
    const [read] = certs.reads;
    expect(read?.url).toBe(`${TEAM}${CERTS_PATH}`);
    expect(read?.init.redirect).toBe('manual');
    expect(read?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('accepts an aud string, a header without typ and a token without nbf', async () => {
    const { keys } = setup();
    const token = await sign(
      primary.privateKey,
      { alg: 'RS256', kid: primary.kid },
      claims({ aud: AUD, nbf: undefined })
    );
    await expect(check(token, keys)).resolves.toBe('operator@miden.team');
  });

  it('refuses a request without a token', async () => {
    const { certs, keys } = setup();
    await expectRefusal(check(null, keys), 401, 'unauthorized');
    await expectRefusal(check('', keys), 401, 'unauthorized');
    expect(certs.reads).toHaveLength(0);
  });

  it('refuses a token that is not a strict compact JWT', async () => {
    expect.hasAssertions();
    const { keys } = setup();
    const valid = await sign(primary.privateKey, header(), claims());
    const [head = '', payload = '', signature = ''] = valid.split('.');
    const bad = [
      `${head}.${payload}`,
      `${valid}.extra`,
      `${head}.${payload}.`,
      `${head}=.${payload}.${signature}`,
      `${head}.${payload}.${signature.replace(/.$/, '+')}`,
      `${part('text')}.${payload}.${signature}`,
      `${base64Url(encoder.encode('{not json'))}.${payload}.${signature}`,
      `${base64Url(new Uint8Array([0xff, 0xfe]))}.${payload}.${signature}`,
      `x.${payload}.${signature}`,
      'a'.repeat(17 * 1024)
    ];
    for (const token of bad) await expectRefusal(check(token, keys), 401, 'unauthorized');
  });

  it.each([
    ['alg HS256', { alg: 'HS256' }],
    ['alg none', { alg: 'none' }],
    ['alg RS512', { alg: 'RS512' }],
    ['no kid', { kid: undefined }],
    ['an empty kid', { kid: '' }],
    ['a number kid', { kid: 7 }],
    ['typ JWS', { typ: 'JWS' }],
    ['a crit list', { crit: ['exp'] }]
  ])('refuses a header with %s', async (_name, extra) => {
    expect.hasAssertions();
    const { keys } = setup();
    const token = await sign(primary.privateKey, header(primary.kid, extra), claims());
    await expectRefusal(check(token, keys), 401, 'unauthorized');
  });

  it('refuses a signature of another key with the same kid, and a changed payload', async () => {
    expect.hasAssertions();
    const { keys } = setup();
    await expectRefusal(check(await sign(stranger.privateKey, header(), claims()), keys), 401, 'unauthorized');
    const valid = await sign(primary.privateKey, header(), claims());
    const [head, , signature] = valid.split('.');
    const changed = `${head}.${part(claims({ email: 'other@miden.team' }))}.${signature}`;
    await expectRefusal(check(changed, keys), 401, 'unauthorized');
  });

  it.each([
    ['another issuer', { iss: 'https://evil.cloudflareaccess.com' }],
    ['an issuer with a trailing slash', { iss: `${TEAM}/` }],
    ['no issuer', { iss: undefined }],
    ['another audience', { aud: ['other'] }],
    ['an audience list with a number', { aud: [AUD, 7] }],
    ['an empty audience list', { aud: [] }],
    ['no audience', { aud: undefined }],
    ['no exp', { exp: undefined }],
    ['an exp text', { exp: String(NOW + 600) }],
    ['an exp in the past, past the skew', { exp: NOW - CLOCK_SKEW_SECONDS }],
    ['an nbf in the future, past the skew', { nbf: NOW + CLOCK_SKEW_SECONDS + 1 }],
    ['an nbf text', { nbf: 'now' }]
  ])('refuses a token with %s', async (_name, extra) => {
    expect.hasAssertions();
    const { keys } = setup();
    await expectRefusal(check(await sign(primary.privateKey, header(), claims(extra)), keys), 401, 'unauthorized');
  });

  it('allows the clock skew on exp and nbf', async () => {
    const { keys } = setup();
    const late = await sign(primary.privateKey, header(), claims({ exp: NOW - CLOCK_SKEW_SECONDS + 1 }));
    await expect(check(late, keys)).resolves.toBe('operator@miden.team');
    const early = await sign(primary.privateKey, header(), claims({ nbf: NOW + CLOCK_SKEW_SECONDS }));
    await expect(check(early, keys)).resolves.toBe('operator@miden.team');
  });

  it('refuses a valid token of an email outside the domain with 403', async () => {
    expect.hasAssertions();
    const { keys } = setup();
    for (const email of [
      'a@evil-miden.team',
      'a@x.miden.team',
      'a@miden.team.evil.example',
      'a@miden.teams',
      'miden.team',
      '@miden.team',
      'a@b@miden.team',
      7,
      undefined
    ]) {
      const token = await sign(primary.privateKey, header(), claims({ email }));
      await expectRefusal(check(token, keys), 403, 'forbidden');
    }
  });

  it('logs no token', async () => {
    const lines: unknown[] = [];
    const levels: ('log' | 'warn' | 'error' | 'info' | 'debug')[] = ['log', 'warn', 'error', 'info', 'debug'];
    for (const level of levels) {
      jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(...args);
      });
    }
    const { certs, keys } = setup();
    const token = await sign(stranger.privateKey, header(), claims());
    await expectRefusal(check(token, keys), 401, 'unauthorized');
    certs.status = 500;
    clock += KEYS_TTL_MS;
    await expectRefusal(check(token, keys), 503, 'service_unavailable');
    expect(lines.join(' ')).not.toContain(token.slice(0, 40));
    expect(lines.join(' ')).not.toContain(token.split('.')[2]?.slice(0, 20));
  });
});

describe('operatorEmail', () => {
  it('keeps only an email of the exact domain', () => {
    expect(operatorEmail('Op@MIDEN.team', 'miden.team')).toBe('op@miden.team');
    expect(() => operatorEmail('op@miden.team ', 'miden.team')).toThrow(ApiError);
  });
});

describe('AccessKeys', () => {
  it('reads the keys again for an unknown kid, at most once in the interval', async () => {
    const { certs, keys } = setup();
    const unknown = await sign(primary.privateKey, header('key-9'), claims());
    await expectRefusal(check(unknown, keys), 401, 'unauthorized');
    expect(certs.reads).toHaveLength(1);
    for (let index = 0; index < 5; index += 1) await expectRefusal(check(unknown, keys), 401, 'unauthorized');
    expect(certs.reads).toHaveLength(1);
    // A known kid is served from memory meanwhile.
    await expect(check(await sign(primary.privateKey, header(), claims()), keys)).resolves.toBe('operator@miden.team');
    clock += KEYS_REFRESH_INTERVAL_MS;
    await expectRefusal(check(unknown, keys), 401, 'unauthorized');
    expect(certs.reads).toHaveLength(2);
  });

  it('takes a rotated key after the interval', async () => {
    const { certs, keys } = setup();
    await expect(check(await sign(primary.privateKey, header(), claims()), keys)).resolves.toBe('operator@miden.team');
    certs.keys = [primary.jwk, rotated.jwk];
    const next = await sign(rotated.privateKey, header(rotated.kid), claims());
    await expectRefusal(check(next, keys), 401, 'unauthorized');
    clock += KEYS_REFRESH_INTERVAL_MS;
    await expect(check(next, keys)).resolves.toBe('operator@miden.team');
    expect(certs.reads).toHaveLength(2);
  });

  it('reads the keys again after their lifetime and drops a removed key', async () => {
    const { certs, keys } = setup();
    const token = await sign(primary.privateKey, header(), claims({ exp: NOW + 3 * 3600 }));
    await expect(check(token, keys)).resolves.toBe('operator@miden.team');
    clock += KEYS_TTL_MS - 1;
    await expect(check(token, keys)).resolves.toBe('operator@miden.team');
    expect(certs.reads).toHaveLength(1);
    certs.keys = [rotated.jwk];
    clock += 1;
    await expectRefusal(check(token, keys), 401, 'unauthorized');
    expect(certs.reads).toHaveLength(2);
  });

  it('answers 503 when it has no current keys and cannot read them, and does not retry before the interval', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { certs, keys } = setup();
    const token = await sign(primary.privateKey, header(), claims());
    certs.status = 500;
    await expectRefusal(check(token, keys), 503, 'service_unavailable');
    certs.status = 200;
    certs.error = new Error('network');
    await expectRefusal(check(token, keys), 503, 'service_unavailable');
    expect(certs.reads).toHaveLength(1);
    clock += KEYS_REFRESH_INTERVAL_MS;
    await expectRefusal(check(token, keys), 503, 'service_unavailable');
    expect(certs.reads).toHaveLength(2);
    certs.error = null;
    clock += KEYS_REFRESH_INTERVAL_MS;
    await expect(check(token, keys)).resolves.toBe('operator@miden.team');
  });

  it('refuses a redirect of the certs endpoint and a body that is not a JWKS', async () => {
    expect.hasAssertions();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const token = await sign(primary.privateKey, header(), claims());
    const redirect = new AccessKeys(
      async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/certs' } }),
      () => clock
    );
    await expectRefusal(check(token, redirect), 503, 'service_unavailable');
    const notJwks = new AccessKeys(
      async () => Response.json([primary.jwk]),
      () => clock
    );
    await expectRefusal(check(token, notJwks), 503, 'service_unavailable');
  });

  it('shares one read between concurrent requests', async () => {
    const { certs, keys } = setup();
    const token = await sign(primary.privateKey, header(), claims());
    const emails = await Promise.all([check(token, keys), check(token, keys), check(token, keys)]);
    expect(emails).toEqual(['operator@miden.team', 'operator@miden.team', 'operator@miden.team']);
    expect(certs.reads).toHaveLength(1);
  });

  it('skips a key that is not an RS256 signing key', async () => {
    const { certs, keys } = setup();
    certs.keys = [
      { ...primary.jwk, alg: 'RS512' },
      { ...primary.jwk, kid: 'enc', use: 'enc' },
      { ...primary.jwk, kid: 'ec', kty: 'EC' },
      { ...primary.jwk, kid: 'bad', n: '!!' },
      rotated.jwk
    ];
    await expectRefusal(check(await sign(primary.privateKey, header(), claims()), keys), 401, 'unauthorized');
    await expect(check(await sign(rotated.privateKey, header(rotated.kid), claims()), keys)).resolves.toBe(
      'operator@miden.team'
    );
  });
});
