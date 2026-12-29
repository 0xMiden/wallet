/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { CLIENT_SECRET as SECRET } from './admin-auth-fakes';
import { REFRESH_TOKEN as TOKEN } from './alerts-fakes';
import { base64UrlDecode, base64UrlEncode } from '../src/admin/encoding';
import { open, seal } from '../src/alerts/seal';

/** The version, the IV and the ciphertext of a new sealed value. */
async function sealedParts(): Promise<{ version: string; iv: string; data: string }> {
  const [version, iv, data, ...rest] = (await seal(SECRET, TOKEN)).split('.');
  if (version === undefined || iv === undefined || data === undefined || rest.length > 0) {
    throw new Error('The value does not have the three parts of a sealed value.');
  }
  return { version, iv, data };
}

/** The base64url part with one bit of its first byte changed. */
function flipped(part: string): string {
  const bytes = base64UrlDecode(part);
  const first = bytes?.[0];
  if (bytes === null || first === undefined) throw new Error('The test part is not base64url.');
  bytes[0] = first ^ 0x01;
  return base64UrlEncode(bytes);
}

describe('seal and open', () => {
  it('gives back the text', async () => {
    const sealed = await seal(SECRET, TOKEN);
    expect(sealed).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain(TOKEN);
    await expect(open(SECRET, sealed)).resolves.toBe(TOKEN);
  });

  it('gives another value for each seal of the same text', async () => {
    const first = await sealedParts();
    const second = await sealedParts();
    // AES-GCM is not safe when two texts have the same key and IV.
    expect(first.iv).not.toBe(second.iv);
    expect(first.data).not.toBe(second.data);
  });

  it('gives null for a wrong secret', async () => {
    const sealed = await seal(SECRET, TOKEN);
    await expect(open('GOCSPX-another-secret', sealed)).resolves.toBeNull();
  });

  it('gives null for each changed byte of the IV and the ciphertext', async () => {
    const { version, iv, data } = await sealedParts();
    await expect(open(SECRET, `${version}.${flipped(iv)}.${data}`)).resolves.toBeNull();
    await expect(open(SECRET, `${version}.${iv}.${flipped(data)}`)).resolves.toBeNull();
  });

  it('gives null for a bad format', async () => {
    const { version, iv, data } = await sealedParts();
    const shortData = base64UrlEncode(new Uint8Array(15));
    const damaged = ['', `v2.${iv}.${data}`, `${version}.${iv}.${data}.extra`, `${version}.${iv}.${shortData}`];
    for (const value of damaged) await expect(open(SECRET, value)).resolves.toBeNull();
  });
});
