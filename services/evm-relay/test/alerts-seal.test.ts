/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { base64UrlDecode, base64UrlEncode } from '../src/admin/encoding';
import { MAX_SEALED_TEXT_BYTES, SEAL_VERSION, open, seal } from '../src/alerts/seal';

const SECRET = 'GOCSPX-test-client-secret';
const TOKEN = '1//0g-test-refresh-token_ABCdef123';
const SEALED_FORMAT = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/;

/** The three parts of a sealed value. */
function partsOf(sealed: string): [string, string, string] {
  const [version, iv, data, ...rest] = sealed.split('.');
  if (version === undefined || iv === undefined || data === undefined || rest.length > 0) {
    throw new Error('The test value is not a sealed value.');
  }
  return [version, iv, data];
}

/** The base64url part with one bit of the byte at `index` changed. */
function flipped(part: string, index: number): string {
  const bytes = base64UrlDecode(part);
  if (bytes === null) throw new Error('The test part is not base64url.');
  const byte = bytes[index];
  if (byte === undefined) throw new Error('The test index is out of range.');
  bytes[index] = byte ^ 0x01;
  return base64UrlEncode(bytes);
}

describe('seal and open', () => {
  it('gives back the text', async () => {
    const sealed = await seal(SECRET, TOKEN);
    expect(sealed).toMatch(SEALED_FORMAT);
    expect(sealed).not.toContain(TOKEN);
    await expect(open(SECRET, sealed)).resolves.toBe(TOKEN);
  });

  it('gives another value for each seal of the same text', async () => {
    const first = await seal(SECRET, TOKEN);
    const second = await seal(SECRET, TOKEN);
    expect(first).not.toBe(second);
    expect(partsOf(first)[1]).not.toBe(partsOf(second)[1]);
    await expect(open(SECRET, first)).resolves.toBe(TOKEN);
    await expect(open(SECRET, second)).resolves.toBe(TOKEN);
  });

  it('seals an empty text', async () => {
    const sealed = await seal(SECRET, '');
    expect(sealed).toMatch(SEALED_FORMAT);
    await expect(open(SECRET, sealed)).resolves.toBe('');
  });

  it('seals a long text and a text that is not ASCII', async () => {
    const long = 'x'.repeat(MAX_SEALED_TEXT_BYTES);
    await expect(open(SECRET, await seal(SECRET, long))).resolves.toBe(long);
    const unicode = 'jeton-é-✓-🔑';
    await expect(open(SECRET, await seal(SECRET, unicode))).resolves.toBe(unicode);
  });

  it('refuses a text that is too long or an empty secret, with a fixed message', async () => {
    const tooLong = 'y'.repeat(MAX_SEALED_TEXT_BYTES + 1);
    await expect(seal(SECRET, tooLong)).rejects.toThrow('The text to seal is too long.');
    await expect(seal('', TOKEN)).rejects.toThrow('The seal secret is empty.');
  });

  it('gives null for a wrong secret', async () => {
    const sealed = await seal(SECRET, TOKEN);
    await expect(open('GOCSPX-another-secret', sealed)).resolves.toBeNull();
    await expect(open(`${SECRET} `, sealed)).resolves.toBeNull();
    await expect(open('', sealed)).resolves.toBeNull();
  });

  it('gives null for each changed byte of the IV and the ciphertext', async () => {
    const sealed = await seal(SECRET, TOKEN);
    const [version, iv, data] = partsOf(sealed);
    const ivLength = base64UrlDecode(iv)?.length ?? 0;
    const dataLength = base64UrlDecode(data)?.length ?? 0;
    expect(ivLength).toBe(12);
    for (let index = 0; index < ivLength; index += 1) {
      await expect(open(SECRET, `${version}.${flipped(iv, index)}.${data}`)).resolves.toBeNull();
    }
    for (let index = 0; index < dataLength; index += 1) {
      await expect(open(SECRET, `${version}.${iv}.${flipped(data, index)}`)).resolves.toBeNull();
    }
  });

  it('gives null for a bad format', async () => {
    const sealed = await seal(SECRET, TOKEN);
    const [version, iv, data] = partsOf(sealed);
    const ivBytes = base64UrlDecode(iv) ?? new Uint8Array();
    const dataBytes = base64UrlDecode(data) ?? new Uint8Array();
    const damaged = [
      '',
      'v1',
      `${version}.${iv}`,
      `${version}.${iv}.${data}.extra`,
      `${version}..${data}`,
      `${version}.${iv}.`,
      `${version}.${iv}.${data}=`,
      `${version}.${iv}.${data.slice(0, -1)}!`,
      `${version}.${base64UrlEncode(ivBytes.slice(0, 11))}.${data}`,
      `${version}.${base64UrlEncode(new Uint8Array([...ivBytes, 0]))}.${data}`,
      `${version}.${iv}.${base64UrlEncode(dataBytes.slice(0, 15))}`,
      `${version}.${iv}.${base64UrlEncode(dataBytes.slice(0, -1))}`,
      `${version}.${iv}.${data}${'A'.repeat(64 * 1024)}`,
      ` ${sealed}`,
      `${sealed}\n`
    ];
    for (const value of damaged) await expect(open(SECRET, value)).resolves.toBeNull();
  });

  it('gives null for another version label', async () => {
    const [version, iv, data] = partsOf(await seal(SECRET, TOKEN));
    expect(version).toBe(SEAL_VERSION);
    for (const other of ['v2', 'V1', 'v0', '1', '']) {
      await expect(open(SECRET, `${other}.${iv}.${data}`)).resolves.toBeNull();
    }
  });

  it('gives null for a base64url text that is not canonical', async () => {
    // A 12-byte IV is 16 base64url characters with no unused bits, so use the data part: 16 + 34 bytes.
    const sealed = await seal(SECRET, TOKEN);
    const [version, iv, data] = partsOf(sealed);
    const bytes = base64UrlDecode(data);
    expect(bytes).not.toBeNull();
    if (bytes === null || bytes.length % 3 === 0) return;
    // The last character carries unused low bits. Set one: the bytes stay the same, the text changes.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = data.slice(-1);
    const changed = `${data.slice(0, -1)}${alphabet[alphabet.indexOf(last) + 1] ?? last}`;
    expect(base64UrlDecode(changed)).toEqual(bytes);
    await expect(open(SECRET, `${version}.${iv}.${changed}`)).resolves.toBeNull();
  });
});
