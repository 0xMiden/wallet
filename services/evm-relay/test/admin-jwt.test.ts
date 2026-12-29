/**
 * @jest-environment node
 */
import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { KID, NOW_MS, base64Url, jwtPart, signJwt, signingKey, type SigningKey } from './admin-auth-fakes';
import {
  KEYS_REFRESH_INTERVAL_MS,
  KEYS_TTL_MS,
  KeysUnavailableError,
  SigningKeys,
  TokenError,
  verifiedClaims,
  type KeysFetcher
} from '../src/admin/jwt';

const CERTS_URL = 'https://certs.example/keys';
const CLAIMS = { sub: 'operator' };

let primary: SigningKey;
let rotated: SigningKey;
let clock = NOW_MS;

beforeAll(async () => {
  [primary, rotated] = await Promise.all([signingKey(), signingKey('key-2')]);
});

afterEach(() => {
  clock = NOW_MS;
  jest.restoreAllMocks();
});

/** A certs endpoint in memory. It records each read. */
class FakeCerts {
  readonly urls: string[] = [];
  readonly inits: RequestInit[] = [];
  keys: SigningKey[] = [primary];
  /** Another answer than the key list, for example a failure. */
  fault: (() => Promise<Response>) | null = null;

  readonly fetch: KeysFetcher = async (url, init) => {
    this.urls.push(url);
    this.inits.push(init);
    return this.fault === null ? Response.json({ keys: this.keys.map(key => key.jwk) }) : this.fault();
  };
}

function setup() {
  const certs = new FakeCerts();
  const keys = new SigningKeys(certs.fetch, () => clock);
  return { certs, check: (token: string) => verifiedClaims(token, CERTS_URL, keys) };
}

describe('verifiedClaims', () => {
  it('refuses a token that is not a strict compact JWT', async () => {
    const { certs, check } = setup();
    const valid = await signJwt(primary, CLAIMS);
    await expect(check(valid)).resolves.toEqual(CLAIMS);
    const [head = '', payload = '', signature = ''] = valid.split('.');
    const bad = [
      '',
      `${head}.${payload}`,
      `${valid}.extra`,
      `${head}.${payload}.`,
      `${head}=.${payload}.${signature}`,
      `${head}.${payload}.${signature.replace(/.$/, '+')}`,
      `${jwtPart('text')}.${payload}.${signature}`,
      `${base64Url(new Uint8Array([0xff, 0xfe]))}.${payload}.${signature}`,
      'a'.repeat(17 * 1024)
    ];
    for (const token of bad) await expect(check(token)).rejects.toBeInstanceOf(TokenError);
    expect(certs.urls).toEqual([CERTS_URL]);
  });

  it.each([
    ['alg none', { alg: 'none' }],
    ['alg HS256', { alg: 'HS256' }],
    ['no kid', { kid: undefined }],
    ['a crit list', { crit: ['exp'] }]
  ])('refuses a header with %s', async (_name, header) => {
    const { certs, check } = setup();
    await expect(check(await signJwt(primary, CLAIMS, header))).rejects.toBeInstanceOf(TokenError);
    // The header check refuses it, before a key read.
    expect(certs.urls).toEqual([]);
  });
});

describe('SigningKeys', () => {
  it('reads the keys again for an unknown kid, at most once in the interval', async () => {
    const { certs, check } = setup();
    const next = await signJwt(rotated, CLAIMS, { kid: 'key-2' });
    for (let index = 0; index < 5; index += 1) await expect(check(next)).rejects.toBeInstanceOf(TokenError);
    expect(certs.urls).toHaveLength(1);
    // A known kid is served from memory meanwhile.
    await expect(check(await signJwt(primary, CLAIMS, { kid: KID }))).resolves.toEqual(CLAIMS);
    certs.keys = [primary, rotated];
    clock += KEYS_REFRESH_INTERVAL_MS;
    await expect(check(next)).resolves.toEqual(CLAIMS);
    expect(certs.urls).toHaveLength(2);
  });

  it('reads the keys again after their lifetime and drops a removed key', async () => {
    const { certs, check } = setup();
    const token = await signJwt(primary, CLAIMS);
    await expect(check(token)).resolves.toEqual(CLAIMS);
    certs.keys = [rotated];
    clock += KEYS_TTL_MS - 1;
    await expect(check(token)).resolves.toEqual(CLAIMS);
    expect(certs.urls).toHaveLength(1);
    clock += 1;
    await expect(check(token)).rejects.toBeInstanceOf(TokenError);
    expect(certs.urls).toHaveLength(2);
  });

  it('gives no key when it has no current keys and cannot read them, and does not retry before the interval', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { certs, check } = setup();
    const token = await signJwt(primary, CLAIMS);
    // A redirect is a failure: the Worker never takes keys from another host.
    certs.fault = async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/keys' } });
    await expect(check(token)).rejects.toBeInstanceOf(KeysUnavailableError);
    expect(certs.inits[0]?.redirect).toBe('manual');
    certs.fault = async () => Promise.reject(new Error('network'));
    await expect(check(token)).rejects.toBeInstanceOf(KeysUnavailableError);
    expect(certs.urls).toHaveLength(1);
    clock += KEYS_REFRESH_INTERVAL_MS;
    await expect(check(token)).rejects.toBeInstanceOf(KeysUnavailableError);
    expect(certs.urls).toHaveLength(2);
    certs.fault = null;
    clock += KEYS_REFRESH_INTERVAL_MS;
    await expect(check(token)).resolves.toEqual(CLAIMS);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(token.slice(0, 20));
  });
});
