/** The Wallet key followed by a raw 32-byte EVM key. */
export interface PrivateKeyPair {
  hotPrivateKey: string;
  evmPrivateKey: string;
}

export const FALCON_HOT_KEY_RAW_HEX_LEN = 1281 * 2;
export const FALCON_HOT_KEY_TAG_HEX = '02';

export function normalizeFalconHotSecretKeyHex(input: string): string | null {
  const hex = input.trim().replace(/^0x/i, '').toLowerCase();
  const raw = hex.length === FALCON_HOT_KEY_RAW_HEX_LEN;
  const tagged = hex.length === FALCON_HOT_KEY_RAW_HEX_LEN + 2 && hex.startsWith(FALCON_HOT_KEY_TAG_HEX);
  return (raw || tagged) && /^[0-9a-f]+$/.test(hex) ? hex : null;
}

const SCALAR_ORDER = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');

function normalizeScalar(input: string): string | null {
  const hex = input.trim().replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  const scalar = BigInt(`0x${hex}`);
  return scalar > BigInt(0) && scalar < SCALAR_ORDER ? hex : null;
}

/** Shared by camera, local image decoding, manual entry, and the vault. */
export function parsePrivateKeyPair(payload: string): PrivateKeyPair | null {
  const fields = payload.split(':');
  if (fields.length !== 2) return null;
  const hotPrivateKey = normalizeScalar(fields[0]!) ?? normalizeFalconHotSecretKeyHex(fields[0]!);
  const evmPrivateKey = normalizeScalar(fields[1]!);
  return hotPrivateKey && evmPrivateKey ? { hotPrivateKey, evmPrivateKey } : null;
}

export function encodePrivateKeyPair(pair: PrivateKeyPair): string {
  return `${pair.hotPrivateKey}:${pair.evmPrivateKey}`;
}
