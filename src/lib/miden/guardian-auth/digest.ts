import { AccountId, Address, Felt, FeltArray, Rpo256, Word } from '@miden-sdk/miden-sdk/lazy';

import type { GuardianAuthAccountRequestOperation, GuardianAuthOperation } from 'lib/adapter/types';
import { accountIdStringToSdk } from 'lib/miden/sdk/helpers';
import { normalizeMidenAddress } from 'lib/miden/sdk/normalize-miden-address';
import { u8ToB64 } from 'lib/shared/helpers';

export const FELT_ORDER = 18446744069414584321n;
export const SESSION_GRANT_SCOPE =
  'Every account this signer cosigns on this Guardian, now or later, until this grant expires';
export const MAX_SESSION_GRANT_WINDOW_SECONDS = 30 * 24 * 60 * 60;
export const MAX_ENDPOINT_CHARS = 2048;
export const MAX_NETWORK_CHARS = 64;
export const MAX_ACCOUNT_ID_CHARS = 128;
export const MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES = 65_536;
export const MAX_JSON_CANONICALIZE_DEPTH = 64;
export const MAX_TX_SUMMARY_B64_CHARS = 131_072;

const SESSION_GRANT_DOMAIN_TAG = 'guardian.session.v1';
const SESSION_REVOKE_ALL_DOMAIN_TAG = 'guardian.session.revoke_all.v1';
const LOOKUP_DOMAIN_TAG = 'guardian.lookup.v1';

const encoder = new TextEncoder();

function release(handle: { free?: () => void } | null | undefined): void {
  handle?.free?.();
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

function normalizeNetworkName(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('network must be a string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_NETWORK_CHARS || !/^[a-zA-Z0-9._:-]+$/.test(trimmed)) {
    throw new Error('network is invalid');
  }
  return trimmed;
}

function normalizeAccountIdString(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('accountId must be a string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ACCOUNT_ID_CHARS || hasWhitespaceOrControlChar(trimmed)) {
    throw new Error('accountId is invalid');
  }
  return trimmed;
}

function operationTag(operation: GuardianAuthAccountRequestOperation | undefined): string {
  switch (operation) {
    case undefined:
    case 'default':
      return '';
    case 'ExecuteDeltaProposal':
      return 'guardian.ExecuteDeltaProposal\0';
    case 'CheckDeltaProposal':
      return 'guardian.CheckDeltaProposal\0';
    default:
      throw new Error('Unsupported Guardian account request operation');
  }
}

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

function canonicalizeJsonValue(value: JsonValue, depth = 0): JsonValue {
  if (depth > MAX_JSON_CANONICALIZE_DEPTH) {
    throw new Error('Guardian request payload exceeds maximum nesting depth');
  }
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeJsonValue(item, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    const sorted: { [key: string]: JsonValue } = {};
    for (const key of Object.keys(value).sort((left, right) => left.localeCompare(right))) {
      sorted[key] = canonicalizeJsonValue(value[key]!, depth + 1);
    }
    return sorted;
  }
  return value;
}

function normalizeJsonUnknown(value: unknown, depth = 0): JsonValue {
  if (depth > MAX_JSON_CANONICALIZE_DEPTH) {
    throw new Error('Guardian request payload exceeds maximum nesting depth');
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return null;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => normalizeJsonUnknown(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: { [key: string]: JsonValue } = {};
    for (const key of Object.keys(value)) {
      const prop = Object.getOwnPropertyDescriptor(value, key)?.value;
      if (prop !== undefined && typeof prop !== 'function' && typeof prop !== 'symbol') {
        out[key] = normalizeJsonUnknown(prop, depth + 1);
      }
    }
    return out;
  }
  return null;
}

/**
 * Normalize and canonicalize a Guardian account request payload identically to
 * `@openzeppelin/guardian-client`'s `RequestAuthPayload.canonicalJsonOf`.
 */
export function canonicalizeGuardianPayloadJson(payload: unknown): {
  normalizedPayload: JsonValue;
  canonicalJson: string;
} {
  let encoded: string | undefined;
  try {
    encoded = payload === undefined ? 'null' : JSON.stringify(payload);
  } catch {
    throw new Error('Guardian request payload is not JSON-serializable');
  }
  if (encoded === undefined) {
    throw new Error('Guardian request payload is not JSON-serializable');
  }
  if (encoder.encode(encoded).length > MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES) {
    throw new Error('Guardian request payload exceeds maximum size');
  }
  const reparsed = normalizeJsonUnknown(JSON.parse(encoded));
  const canonicalJson = JSON.stringify(canonicalizeJsonValue(reparsed));
  if (encoder.encode(canonicalJson).length > MAX_ACCOUNT_REQUEST_PAYLOAD_BYTES) {
    throw new Error('Guardian request payload exceeds maximum size');
  }
  return { normalizedPayload: reparsed, canonicalJson };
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
  const guardianEndpoint = normalizeGuardianEndpoint(operation.guardianEndpoint);

  switch (operation.kind) {
    case 'sessionGrant': {
      const issuedAt = normalizeSafeNonNegativeInt(operation.issuedAt, 'issuedAt');
      const expiresAt = normalizeSafeNonNegativeInt(operation.expiresAt, 'expiresAt');
      if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_SESSION_GRANT_WINDOW_SECONDS) {
        throw new Error('Session grant validity window is invalid');
      }
      formatGuardianUtcSeconds(issuedAt);
      formatGuardianUtcSeconds(expiresAt);
      return {
        kind: 'sessionGrant',
        guardianEndpoint,
        guardianCommitment: normalizeCommitmentHex(operation.guardianCommitment, 'guardianCommitment'),
        signerCommitment: normalizeCommitmentHex(operation.signerCommitment, 'signerCommitment'),
        sessionPublicKey: normalizeSessionPublicKeyHex(operation.sessionPublicKey),
        issuedAt,
        expiresAt,
        network: normalizeNetworkName(operation.network)
      };
    }

    case 'sessionRevokeAll':
      return {
        kind: 'sessionRevokeAll',
        guardianEndpoint,
        signerCommitment: normalizeCommitmentHex(operation.signerCommitment, 'signerCommitment'),
        timestampMs: normalizeSafeNonNegativeInt(operation.timestampMs, 'timestampMs')
      };

    case 'lookup':
      return {
        kind: 'lookup',
        guardianEndpoint,
        keyCommitmentHex: normalizeCommitmentHex(operation.keyCommitmentHex, 'keyCommitmentHex'),
        timestampMs: normalizeSafeNonNegativeInt(operation.timestampMs, 'timestampMs')
      };

    case 'accountRequest': {
      const accountId = normalizeAccountIdString(operation.accountId);
      const timestampMs = normalizeSafeNonNegativeInt(operation.timestampMs, 'timestampMs');
      const reqOp =
        operation.operation === undefined
          ? undefined
          : operation.operation === 'default' ||
              operation.operation === 'ExecuteDeltaProposal' ||
              operation.operation === 'CheckDeltaProposal'
            ? operation.operation
            : (() => {
                throw new Error('Unsupported Guardian account request operation');
              })();
      const legacy = operation.legacyAccountTimestampOnly === true;
      if (
        operation.legacyAccountTimestampOnly !== undefined &&
        typeof operation.legacyAccountTimestampOnly !== 'boolean'
      ) {
        throw new Error('legacyAccountTimestampOnly must be a boolean');
      }
      if (legacy) {
        if (operation.payload !== undefined || (reqOp !== undefined && reqOp !== 'default')) {
          throw new Error('legacyAccountTimestampOnly cannot carry a payload or operation');
        }
        return {
          kind: 'accountRequest',
          guardianEndpoint,
          accountId,
          timestampMs,
          legacyAccountTimestampOnly: true
        };
      }
      const { normalizedPayload } = canonicalizeGuardianPayloadJson(operation.payload);
      return {
        kind: 'accountRequest',
        guardianEndpoint,
        accountId,
        timestampMs,
        ...(reqOp !== undefined ? { operation: reqOp } : {}),
        ...(operation.payload !== undefined ? { payload: normalizedPayload } : {})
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
  try {
    return felts.map(f => f.asInt());
  } finally {
    felts.forEach(release);
  }
}

function hashFeltValuesToWord(values: readonly bigint[]): Word {
  const feltArray = new FeltArray(values.map(value => new Felt(value)));
  try {
    return Rpo256.hashElements(feltArray);
  } finally {
    release(feltArray);
  }
}

function hashFeltValuesToBigInts(values: readonly bigint[]): bigint[] {
  const word = hashFeltValuesToWord(values);
  try {
    return wordValuesFromWord(word);
  } finally {
    release(word);
  }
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
  const word = Word.fromHex(hex);
  try {
    return wordValuesFromWord(word);
  } finally {
    release(word);
  }
}

function hashBytesToValues(bytes: Uint8Array): bigint[] {
  return hashFeltValuesToBigInts(feltsFromBytesValues(bytes));
}

function parseAccountId(accountRef: string): AccountId {
  const normalized = normalizeMidenAddress(accountRef);
  const base = normalized.includes('_') ? normalized.slice(0, normalized.indexOf('_')) : normalized;
  if (base.startsWith('0x') || base.startsWith('0X')) {
    return AccountId.fromHex(`0x${base.slice(2)}`);
  }
  const addr = Address.fromBech32(base);
  try {
    return addr.accountId() ?? accountIdStringToSdk(base);
  } finally {
    release(addr);
  }
}

export interface ComputedGuardianAuthDigest {
  wordHex: string;
  wordBytesB64: string;
  normalizedOperation: GuardianAuthOperation;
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
  switch (normalized.kind) {
    case 'sessionGrant':
      elements = [
        ...hashFeltValuesToBigInts(packU64LEValues(encoder.encode(SESSION_GRANT_DOMAIN_TAG))),
        ...wordHexValues(normalized.signerCommitment),
        ...feltsFromBytesValues(hexToBytes(normalized.sessionPublicKey)),
        ...hashBytesToValues(encoder.encode(normalizedOrigin)),
        feltFromU64Reduced(BigInt(normalized.issuedAt)),
        feltFromU64Reduced(BigInt(normalized.expiresAt)),
        ...hashBytesToValues(encoder.encode(formatGuardianUtcSeconds(normalized.expiresAt))),
        ...hashBytesToValues(encoder.encode(SESSION_GRANT_SCOPE)),
        ...wordHexValues(normalized.guardianCommitment),
        ...hashBytesToValues(encoder.encode(normalized.network))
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
        ...wordHexValues(normalized.keyCommitmentHex)
      ];
      break;

    case 'accountRequest': {
      const sdkAccountId = parseAccountId(normalized.accountId);
      let prefixFelt: Felt | undefined;
      let suffixFelt: Felt | undefined;
      try {
        prefixFelt = sdkAccountId.prefix();
        suffixFelt = sdkAccountId.suffix();
        const prefixVal = prefixFelt.asInt();
        const suffixVal = suffixFelt.asInt();
        const timestampFelt = feltFromU64Reduced(BigInt(normalized.timestampMs));
        if (normalized.legacyAccountTimestampOnly) {
          elements = [prefixVal, suffixVal, timestampFelt, 0n];
        } else {
          const tag = operationTag(normalized.operation);
          const { canonicalJson } = canonicalizeGuardianPayloadJson(normalized.payload);
          const bytes = encoder.encode(tag + canonicalJson);
          const payloadWord = bytes.length === 0 ? [0n, 0n, 0n, 0n] : hashFeltValuesToBigInts(packU64LEValues(bytes));
          elements = [prefixVal, suffixVal, timestampFelt, ...payloadWord];
        }
      } finally {
        release(prefixFelt);
        release(suffixFelt);
        release(sdkAccountId);
      }
      break;
    }
  }

  const word = hashFeltValuesToWord(elements);
  try {
    return {
      wordHex: word.toHex(),
      wordBytesB64: u8ToB64(word.serialize()),
      normalizedOperation: normalized
    };
  } finally {
    release(word);
  }
}
