// The encryption of the stored body: AES-256-GCM, with the release ID as additional data.
// Stored bytes: 12 bytes of IV, then the ciphertext with its tag.
import { isRecord } from './http';
import { parseReleaseBody } from './parse';
import type { ReleaseBody } from './types';

const KEY = /^[0-9a-fA-F]{64}$/;
const IV_BYTES = 12;

export interface PayloadKeys {
  readonly current: string | undefined;
  readonly previous: string | undefined;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from({ length: hex.length / 2 }, (_, index) => parseInt(hex.slice(index * 2, index * 2 + 2), 16));
}

/** True when the Worker can store a body. */
export function hasPayloadKey(keys: PayloadKeys): boolean {
  return keys.current !== undefined && KEY.test(keys.current);
}

function importKey(key: string, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  if (!KEY.test(key)) throw new Error('payload_key_invalid');
  return crypto.subtle.importKey('raw', fromHex(key), 'AES-GCM', false, [usage]);
}

export async function sealBody(text: string, id: string, keys: PayloadKeys): Promise<Uint8Array<ArrayBuffer>> {
  if (keys.current === undefined) throw new Error('payload_key_missing');
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const encoder = new TextEncoder();
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(id) },
    await importKey(keys.current, 'encrypt'),
    encoder.encode(text)
  );
  const stored = new Uint8Array(IV_BYTES + sealed.byteLength);
  stored.set(iv);
  stored.set(new Uint8Array(sealed), IV_BYTES);
  return stored;
}

/** Decrypt with the current key, then with the previous key. */
export async function openBody(stored: Uint8Array<ArrayBuffer>, id: string, keys: PayloadKeys): Promise<ReleaseBody> {
  for (const key of [keys.current, keys.previous]) {
    if (key === undefined || !KEY.test(key)) continue;
    let text: string;
    try {
      const opened = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: stored.slice(0, IV_BYTES), additionalData: new TextEncoder().encode(id) },
        await importKey(key, 'decrypt'),
        stored.slice(IV_BYTES)
      );
      text = new TextDecoder().decode(opened);
    } catch {
      continue;
    }
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) break;
    // The request already had the check of the time.
    return parseReleaseBody(value, Number.MAX_SAFE_INTEGER);
  }
  throw new Error('payload_unreadable');
}

/** The fingerprint of a body. The ID in it keeps equal bodies of two releases from the same value. */
export async function digestBody(text: string, id: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${id}\n${text}`));
  return toHex(new Uint8Array(hash));
}
