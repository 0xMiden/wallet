import { Felt, FeltArray, Rpo256, Word } from '@miden-sdk/miden-sdk/lazy';

import type { GuardianAuthOperation } from 'lib/adapter/types';
import { accountRefToSdk } from 'lib/miden/sdk/helpers';
import { normalizeMidenAddress } from 'lib/miden/sdk/normalize-miden-address';
import { readWasmHandle } from 'lib/miden/sdk/wasm-handle';
import type { GuardianRequestPayloadPreview } from 'lib/miden/types';
import { u8ToB64 } from 'lib/shared/helpers';

export const FELT_ORDER = 18446744069414584321n;
export const SESSION_GRANT_SCOPE =
  'Every account this signer cosigns on this Guardian, now or later, until this grant expires';
export const MAX_SESSION_GRANT_WINDOW_SECONDS = 30 * 24 * 60 * 60;
export const MAX_ENDPOINT_CHARS = 2048;
export const MAX_NETWORK_CHARS = 64;
export const MAX_ACCOUNT_ID_CHARS = 128;
export const MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES = 1_048_576;
export const MAX_TX_SUMMARY_B64_CHARS = 1_048_576;
export const MAX_SESSION_GRANT_ORIGIN_BYTES = 256;
export const MAX_GUARDIAN_TIMESTAMP_MS = 8_640_000_000_000_000;

const SESSION_GRANT_DOMAIN_TAG = 'guardian.session.v1';
const SESSION_REVOKE_ALL_DOMAIN_TAG = 'guardian.session.revoke_all.v1';
const LOOKUP_DOMAIN_TAG = 'guardian.lookup.v1';
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_PAYLOAD_PREVIEW_CHARS = 2048;
const MAX_PAYLOAD_HEX_BYTES = 256;

const encoder = new TextEncoder();
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

function base64CharValue(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 43) return 62;
  if (code === 47) return 63;
  return -1;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function hasWhitespaceOrControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || /\s/.test(value[i]!)) {
      return true;
    }
  }
  return false;
}

/** Validate and normalize a Guardian HTTP(S) endpoint URL (no credentials, query, or fragment). */
export function normalizeGuardianEndpoint(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('Guardian endpoint must be a string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ENDPOINT_CHARS || hasWhitespaceOrControlChar(trimmed)) {
    throw new Error('Guardian endpoint is invalid');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Guardian endpoint must be a valid URL');
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Guardian endpoint must not contain credentials, query, or fragment');
  }
  const protocolAllowed =
    parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname));
  if (!protocolAllowed) {
    throw new Error('Guardian endpoint must use HTTPS (or http://localhost for local development)');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/** Normalize a 32-byte 0x-prefixed hex commitment. */
export function normalizeCommitmentHex(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !/^0[xX][0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`${label} must be a 32-byte 0x-prefixed hex commitment`);
  }
  return `0x${raw.slice(2).toLowerCase()}`;
}

/** Validate and normalize a 33-byte SEC1 compressed secp256r1 public key (0x02 / 0x03 prefix). */
export function normalizeSessionPublicKeyHex(raw: unknown): string {
  if (typeof raw !== 'string' || !/^0[xX](02|03)[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error('sessionPublicKey must be a 33-byte compressed SEC1 P-256 public key');
  }
  return `0x${raw.slice(2).toLowerCase()}`;
}

function normalizeSafeNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function normalizeTimestampMs(value: unknown, label: string): number {
  const ms = normalizeSafeNonNegativeInt(value, label);
  if (ms > MAX_GUARDIAN_TIMESTAMP_MS || Number.isNaN(new Date(ms).getTime())) {
    throw new Error(`${label} is out of range`);
  }
  return ms;
}

function normalizeNetworkName(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('network must be a string');
  if (raw !== raw.trim()) throw new Error('network is invalid');
  if (!raw || raw.length > MAX_NETWORK_CHARS || !/^[a-zA-Z0-9._:-]+$/.test(raw)) {
    throw new Error('network is invalid');
  }
  return raw;
}

function normalizeAccountIdString(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('accountId must be a string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ACCOUNT_ID_CHARS || hasWhitespaceOrControlChar(trimmed)) {
    throw new Error('accountId is invalid');
  }
  return trimmed;
}

/** Validate a canonical Base64 byte payload within `maxBytes` in O(1) trailing-bit check without decoding. */
export function validateStrictBase64(raw: unknown, label: string, maxBytes: number): string {
  if (typeof raw !== 'string') {
    throw new Error(`${label} must be a Base64 string`);
  }
  const maxB64Len = Math.ceil(maxBytes / 3) * 4;
  if (raw.length > maxB64Len || raw.length % 4 !== 0 || !BASE64_PATTERN.test(raw)) {
    throw new Error(`${label} has invalid Base64 encoding`);
  }
  if (raw.length === 0) {
    return '';
  }
  let padding = 0;
  if (raw.endsWith('==')) padding = 2;
  else if (raw.endsWith('=')) padding = 1;
  const decodedLength = (raw.length / 4) * 3 - padding;
  if (decodedLength > maxBytes) {
    throw new Error(`${label} exceeds maximum size`);
  }
  if (padding === 2) {
    const val = base64CharValue(raw[raw.length - 3]!);
    if ((val & 0x0f) !== 0) {
      throw new Error(`${label} has non-canonical Base64 encoding`);
    }
  } else if (padding === 1) {
    const val = base64CharValue(raw[raw.length - 2]!);
    if ((val & 0x03) !== 0) {
      throw new Error(`${label} has non-canonical Base64 encoding`);
    }
  }
  return raw;
}

/** Decode and validate a canonical Base64 byte payload within `maxBytes`. */
export function decodeStrictBase64(
  raw: unknown,
  label: string,
  maxBytes: number
): { bytes: Uint8Array; canonicalB64: string } {
  const canonicalB64 = validateStrictBase64(raw, label, maxBytes);
  if (canonicalB64.length === 0) {
    return { bytes: new Uint8Array(0), canonicalB64: '' };
  }
  let binary: string;
  try {
    binary = atob(canonicalB64);
  } catch {
    throw new Error(`${label} has invalid Base64 encoding`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { bytes, canonicalB64 };
}

function hasUnsafeTextControl(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
    if (code === 0x200e || code === 0x200f) return true;
  }
  return false;
}

/**
 * Format canonical `requestPayload` bytes safely for confirmation prompts (printable UTF-8 text or
 * `0x`-hex summary for binary payloads, avoiding control/bidirectional spoofing characters).
 */
export function formatGuardianRequestPayloadPreview(
  requestPayload: string | Uint8Array
): GuardianRequestPayloadPreview {
  const bytes =
    requestPayload instanceof Uint8Array
      ? requestPayload
      : decodeStrictBase64(requestPayload, 'requestPayload', MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES).bytes;
  if (bytes.length === 0) {
    return { payloadText: '(empty)', byteLength: 0 };
  }

  let action: string | undefined;
  let bodyBytes = bytes;
  const nullIdx = bytes.indexOf(0);
  if (nullIdx > 0 && nullIdx <= 64) {
    try {
      const prefix = strictUtf8Decoder.decode(bytes.subarray(0, nullIdx));
      if (/^[a-zA-Z0-9._:-]+$/.test(prefix)) {
        action = prefix;
        bodyBytes = bytes.subarray(nullIdx + 1);
      }
    } catch {
      // Non-UTF-8 bytes before NUL fall through to UTF-8 decode or hex summary below.
    }
  }

  if (bodyBytes.length === 0 && action !== undefined) {
    return { action, payloadText: '(empty)', byteLength: bytes.length };
  }

  try {
    const decoded = strictUtf8Decoder.decode(bodyBytes);
    if (!hasUnsafeTextControl(decoded)) {
      const truncated =
        decoded.length > MAX_PAYLOAD_PREVIEW_CHARS
          ? `${decoded.slice(0, MAX_PAYLOAD_PREVIEW_CHARS)}... (${bytes.length} bytes total)`
          : decoded;
      return {
        ...(action !== undefined ? { action } : {}),
        payloadText: truncated,
        byteLength: bytes.length
      };
    }
  } catch {
    // Non-UTF-8 bytes fall back to hex summary below.
  }

  const slice = bytes.subarray(0, MAX_PAYLOAD_HEX_BYTES);
  const hex = `0x${Array.from(slice, byte => byte.toString(16).padStart(2, '0')).join('')}`;
  return {
    payloadText:
      bytes.length > MAX_PAYLOAD_HEX_BYTES
        ? `${hex}... (${bytes.length} bytes total)`
        : `${hex} (${bytes.length} bytes)`,
    byteLength: bytes.length
  };
}

/** Format Unix seconds cleanly as `YYYY-MM-DD HH:MM:SS UTC`, matching `sessionGrantDigest`. */
export function formatGuardianUtcSeconds(unixSeconds: number): string {
  const iso = new Date(unixSeconds * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

/** Normalize browser origin string cleanly without adding path suffixes. */
export function normalizeCallerOrigin(origin: string): string {
  const trimmed = origin.trim();
  if (!trimmed) throw new Error('Origin is required');
  const parsed = new URL(trimmed);
  if (parsed.origin === 'null') {
    throw new Error('Opaque origins cannot sign Guardian requests');
  }
  return parsed.origin;
}

/** Validate and normalize any `GuardianAuthOperation` prior to confirmation or digest derivation. */
export function validateAndNormalizeGuardianAuthOperation(operation: unknown): GuardianAuthOperation {
  if (!isPlainRecord(operation) || typeof operation.kind !== 'string') {
    throw new Error('Guardian auth operation is invalid');
  }
  if (operation.version !== undefined && operation.version !== 1) {
    throw new Error('Unsupported Guardian auth request version');
  }

  const guardianEndpoint =
    operation.guardianEndpoint !== undefined ? normalizeGuardianEndpoint(operation.guardianEndpoint) : undefined;
  const signerCommitment = normalizeCommitmentHex(operation.signerCommitment, 'signerCommitment');
  const expectedDigest =
    operation.digest !== undefined ? normalizeCommitmentHex(operation.digest, 'digest') : undefined;

  const baseFields = {
    ...(operation.version !== undefined ? { version: 1 as const } : {}),
    ...(guardianEndpoint !== undefined ? { guardianEndpoint } : {}),
    signerCommitment,
    ...(expectedDigest !== undefined ? { digest: expectedDigest } : {})
  };

  switch (operation.kind) {
    case 'sessionGrant': {
      if (!isPlainRecord(operation.grant)) {
        throw new Error('Session grant fields are required');
      }
      const { grant } = operation;
      const grantSignerCommitment = normalizeCommitmentHex(grant.signerCommitment, 'grant.signerCommitment');
      if (grantSignerCommitment !== signerCommitment) {
        throw new Error('Session grant signerCommitment does not match signerCommitment');
      }
      const issuedAt = normalizeSafeNonNegativeInt(grant.issuedAt, 'issuedAt');
      const expiresAt = normalizeSafeNonNegativeInt(grant.expiresAt, 'expiresAt');
      if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_SESSION_GRANT_WINDOW_SECONDS) {
        throw new Error('Session grant validity window is invalid');
      }
      formatGuardianUtcSeconds(issuedAt);
      formatGuardianUtcSeconds(expiresAt);

      let grantOrigin: string | undefined;
      if (grant.origin !== undefined) {
        if (typeof grant.origin !== 'string' || grant.origin.length === 0) {
          throw new Error('Session grant origin is invalid');
        }
        if (encoder.encode(grant.origin).length > MAX_SESSION_GRANT_ORIGIN_BYTES) {
          throw new Error('Session grant origin is too long');
        }
        const canonicalOrigin = normalizeCallerOrigin(grant.origin);
        if (grant.origin !== canonicalOrigin) {
          throw new Error('Session grant origin must be a canonical origin');
        }
        grantOrigin = canonicalOrigin;
      }

      return {
        kind: 'sessionGrant',
        ...baseFields,
        grant: {
          signerCommitment: grantSignerCommitment,
          sessionPublicKey: normalizeSessionPublicKeyHex(grant.sessionPublicKey),
          ...(grantOrigin !== undefined ? { origin: grantOrigin } : {}),
          issuedAt,
          expiresAt,
          guardianCommitment: normalizeCommitmentHex(grant.guardianCommitment, 'guardianCommitment'),
          network: normalizeNetworkName(grant.network)
        }
      };
    }

    case 'sessionRevokeAll':
      return {
        kind: 'sessionRevokeAll',
        ...baseFields,
        timestampMs: normalizeTimestampMs(operation.timestampMs, 'timestampMs')
      };

    case 'lookup': {
      const keyCommitment = normalizeCommitmentHex(operation.keyCommitment, 'keyCommitment');
      if (keyCommitment !== signerCommitment) {
        throw new Error('Guardian lookup keyCommitment does not match signerCommitment');
      }
      return {
        kind: 'lookup',
        ...baseFields,
        keyCommitment,
        timestampMs: normalizeTimestampMs(operation.timestampMs, 'timestampMs')
      };
    }

    case 'accountRequest': {
      const accountId = normalizeAccountIdString(operation.accountId);
      const timestamp = normalizeTimestampMs(operation.timestamp, 'timestamp');
      const requestPayload =
        operation.requestPayload !== undefined
          ? validateStrictBase64(operation.requestPayload, 'requestPayload', MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES)
          : undefined;
      return {
        kind: 'accountRequest',
        ...baseFields,
        accountId,
        timestamp,
        ...(requestPayload !== undefined ? { requestPayload } : {})
      };
    }

    default:
      throw new Error('Unsupported Guardian auth operation');
  }
}

export function feltFromU64Reduced(value: bigint): bigint {
  return BigInt.asUintN(64, value) % FELT_ORDER;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function wordValuesFromWord(word: Word): bigint[] {
  const felts = word.toFelts();
  return readWasmHandle({ free: () => felts.forEach(f => f.free?.()) }, () => felts.map(f => f.asInt()));
}

function hashFeltValuesToWord(values: readonly bigint[]): Word {
  // `hashElements` takes ownership of the array, so it is not freed here: freeing a consumed handle throws.
  return Rpo256.hashElements(new FeltArray(values.map(value => new Felt(value))));
}

function hashFeltValuesToBigInts(values: readonly bigint[]): bigint[] {
  return readWasmHandle(hashFeltValuesToWord(values), word => wordValuesFromWord(word));
}

function packU64LEValues(bytes: Uint8Array): bigint[] {
  const felts: bigint[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8) {
    let packed = 0n;
    for (let i = 0; i < 8 && offset + i < bytes.length; i += 1) {
      packed |= BigInt(bytes[offset + i]!) << BigInt(8 * i);
    }
    felts.push(feltFromU64Reduced(packed));
  }
  return felts;
}

function feltsFromBytesValues(bytes: Uint8Array): bigint[] {
  const felts: bigint[] = [BigInt(bytes.length)];
  for (let offset = 0; offset < bytes.length; offset += 4) {
    let value = 0n;
    for (let i = 0; i < 4; i += 1) {
      const byte = offset + i < bytes.length ? bytes[offset + i]! : 0;
      value += BigInt(byte) << BigInt(8 * i);
    }
    felts.push(value);
  }
  return felts;
}

function wordHexValues(hex: string): bigint[] {
  return readWasmHandle(Word.fromHex(hex), word => wordValuesFromWord(word));
}

function hashBytesToValues(bytes: Uint8Array): bigint[] {
  return hashFeltValuesToBigInts(feltsFromBytesValues(bytes));
}

export interface ComputedGuardianAuthDigest {
  wordHex: string;
  wordBytesB64: string;
  normalizedOperation: GuardianAuthOperation;
  requestPayloadBytes?: Uint8Array;
}

/**
 * Recompute the canonical RPO256 `Word` digest for a `GuardianAuthOperation` inside WASM,
 * binding the caller's verified `origin` for `sessionGrant`. Call inside `withWasmClientLock`
 * or after WASM is initialized.
 */
export function computeGuardianAuthDigest(
  operation: GuardianAuthOperation,
  origin: string
): ComputedGuardianAuthDigest {
  const normalized = validateAndNormalizeGuardianAuthOperation(operation);
  const normalizedOrigin = normalizeCallerOrigin(origin);

  let elements: bigint[];
  let requestPayloadBytes: Uint8Array | undefined;
  switch (normalized.kind) {
    case 'sessionGrant':
      if (encoder.encode(normalizedOrigin).length > MAX_SESSION_GRANT_ORIGIN_BYTES) {
        throw new Error('Session grant origin is too long');
      }
      if (normalized.grant.origin !== undefined && normalized.grant.origin !== normalizedOrigin) {
        throw new Error('Session grant origin does not match caller origin');
      }
      elements = [
        ...hashFeltValuesToBigInts(packU64LEValues(encoder.encode(SESSION_GRANT_DOMAIN_TAG))),
        ...wordHexValues(normalized.grant.signerCommitment),
        ...feltsFromBytesValues(hexToBytes(normalized.grant.sessionPublicKey)),
        ...hashBytesToValues(encoder.encode(normalizedOrigin)),
        feltFromU64Reduced(BigInt(normalized.grant.issuedAt)),
        feltFromU64Reduced(BigInt(normalized.grant.expiresAt)),
        ...hashBytesToValues(encoder.encode(formatGuardianUtcSeconds(normalized.grant.expiresAt))),
        ...hashBytesToValues(encoder.encode(SESSION_GRANT_SCOPE)),
        ...wordHexValues(normalized.grant.guardianCommitment),
        ...hashBytesToValues(encoder.encode(normalized.grant.network))
      ];
      break;

    case 'sessionRevokeAll':
      elements = [
        ...hashFeltValuesToBigInts(packU64LEValues(encoder.encode(SESSION_REVOKE_ALL_DOMAIN_TAG))),
        feltFromU64Reduced(BigInt(normalized.timestampMs)),
        ...wordHexValues(normalized.signerCommitment)
      ];
      break;

    case 'lookup':
      elements = [
        ...hashFeltValuesToBigInts(packU64LEValues(encoder.encode(LOOKUP_DOMAIN_TAG))),
        feltFromU64Reduced(BigInt(normalized.timestampMs)),
        ...wordHexValues(normalized.keyCommitment)
      ];
      break;

    case 'accountRequest': {
      const accountElements = readWasmHandle(
        accountRefToSdk(normalizeMidenAddress(normalized.accountId)),
        sdkAccountId =>
          readWasmHandle(sdkAccountId.prefix(), prefixFelt =>
            readWasmHandle(sdkAccountId.suffix(), suffixFelt => [
              prefixFelt.asInt(),
              suffixFelt.asInt(),
              feltFromU64Reduced(BigInt(normalized.timestamp))
            ])
          )
      );
      if (normalized.requestPayload === undefined) {
        elements = [...accountElements, 0n];
      } else {
        const { bytes } = decodeStrictBase64(
          normalized.requestPayload,
          'requestPayload',
          MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES
        );
        requestPayloadBytes = bytes;
        const payloadWord = bytes.length === 0 ? [0n, 0n, 0n, 0n] : hashFeltValuesToBigInts(packU64LEValues(bytes));
        elements = [...accountElements, ...payloadWord];
      }
      break;
    }
  }

  return readWasmHandle(hashFeltValuesToWord(elements), word => {
    const wordHex = word.toHex();
    if (normalized.digest !== undefined && wordHex.toLowerCase() !== normalized.digest) {
      throw new Error('Guardian auth digest does not match the reconstructed request');
    }
    return {
      wordHex,
      wordBytesB64: u8ToB64(word.serialize()),
      normalizedOperation: normalized,
      ...(requestPayloadBytes !== undefined ? { requestPayloadBytes } : {})
    };
  });
}
