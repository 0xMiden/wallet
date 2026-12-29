// Small byte helpers of the dashboard sign-in: base64url (RFC 4648, section 5, with no padding) and a text compare whose
// time does not depend on the position of the first difference.

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The base64url text of the bytes, with no padding. */
export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The bytes of a base64url text with no padding, or null when the text is not base64url. */
export function base64UrlDecode(text: string): Uint8Array | null {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return null;
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

/**
 * True when the two texts are equal. The time depends only on the length, not on the position of the first different
 * character. The texts that the Worker compares (state, nonce) have a fixed length, so the length tells nothing.
 */
export function sameText(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}
