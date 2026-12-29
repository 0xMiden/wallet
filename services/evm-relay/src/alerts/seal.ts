// Seal and open a small secret text (the refresh token of the alert sender) for storage.
//
// The key is AES-256-GCM. It comes from HKDF-SHA256 of a Worker secret (the caller gives the Google client secret),
// with a fixed salt and a fixed `info` label that names this purpose and the version. Thus the same Worker secret gives
// another key for each other purpose, and a sealed value of this purpose opens with no other key.
//
// A sealed value is `v1.<base64url(iv)>.<base64url(ciphertext and tag)>`. The IV is 12 random bytes, new for each
// seal. The version label is also the additional data of AES-GCM, so a changed version label makes the tag check fail.
// `open` gives null for each failure. No error holds the text or the key.
import { base64UrlDecode, base64UrlEncode } from '../admin/encoding';

/** The version label at the start of a sealed value. */
export const SEAL_VERSION = 'v1';
/** The HKDF `info` label: the purpose and the version of the key. */
export const SEAL_INFO = 'evm-relay/alerts/sender-refresh-token/v1';
/** The longest text that `seal` accepts, in UTF-8 bytes. A Google refresh token is about 100 bytes. */
export const MAX_SEALED_TEXT_BYTES = 16 * 1024;

/** The fixed HKDF salt. The Worker secret is the only secret input; the salt only separates this use. */
const SEAL_SALT = 'evm-relay-alerts-seal';
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** The longest sealed value that `open` reads. */
const MAX_SEALED_LENGTH = 4 + 16 + Math.ceil(((MAX_SEALED_TEXT_BYTES + TAG_BYTES) * 4) / 3) + 8;

const encoder = new TextEncoder();

/** The AES-GCM key of the Worker secret. */
async function sealKey(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(SEAL_SALT), info: encoder.encode(SEAL_INFO) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Seal the text with a key of the Worker secret. Each call gives another value, because the IV is random. It throws an
 * Error with a fixed message when the secret is empty or the text is too long.
 */
export async function seal(secret: string, text: string): Promise<string> {
  if (secret === '') throw new Error('The seal secret is empty.');
  const plain = encoder.encode(text);
  if (plain.length > MAX_SEALED_TEXT_BYTES) throw new Error('The text to seal is too long.');
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(SEAL_VERSION), tagLength: TAG_BYTES * 8 },
    await sealKey(secret),
    plain
  );
  return `${SEAL_VERSION}.${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(sealed))}`;
}

/**
 * The text of a sealed value, or null for each failure: a bad format, another version, a wrong secret, or a changed
 * byte. It never throws.
 */
export async function open(secret: string, sealed: string): Promise<string | null> {
  if (secret === '' || sealed.length > MAX_SEALED_LENGTH) return null;
  const [version, ivText, dataText, ...rest] = sealed.split('.');
  if (version !== SEAL_VERSION || ivText === undefined || dataText === undefined || rest.length > 0) return null;
  const iv = base64UrlDecode(ivText);
  const data = base64UrlDecode(dataText);
  if (iv === null || data === null || iv.length !== IV_BYTES || data.length < TAG_BYTES) return null;
  // base64url can hold more than one text for the same bytes (unused low bits). Accept only the canonical text.
  if (base64UrlEncode(iv) !== ivText || base64UrlEncode(data) !== dataText) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(SEAL_VERSION), tagLength: TAG_BYTES * 8 },
      await sealKey(secret),
      data
    );
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plain);
  } catch {
    return null;
  }
}
