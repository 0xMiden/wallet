import { accountHex15ToBytes, bytesToAccountHex15 } from './crypto';
import { ClaimPacketPayloadError } from './errors';
import { MAX_RED_PACKET_SLOTS } from './note-script-roots';
import type { ClaimPacketNetwork, ParsedClaimLinkPayload } from './types';

export const CLAIM_LINK_VERSION = 1;
export const DEFAULT_CLAIM_LINK_BASE_URL = 'https://bread.miden.xyz/claim';
export const MAX_CLAIM_MEMO_UTF8_BYTES = 64;
export const MAX_CLAIM_SYMBOL_UTF8_BYTES = 12;
export const MAX_CLAIM_PREVIEW_DECIMALS = 18;
export const MAX_CLAIM_PAYLOAD_BYTES = 512;

export function crc16CcittFalse(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= (bytes[i]! & 0xff) << 8;
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

export function sanitizeClaimMemo(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069<>]/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/www\.\S+/gi, ' ')
    .replace(/\b[a-z0-9-]{1,63}\.(?:com|org|net|xyz|io|app|gg|me|co|link|site|top|click|ly)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

const FLAG_INDIVIDUAL_MODE = 0x01;
const FLAG_HAS_FEE_DUST = 0x02;
const FLAG_HAS_MEMO = 0x04;
const FLAG_EQUAL_SPLIT = 0x08;
const FLAG_HAS_PREVIEW_META = 0x10;
const NETWORK_MASK = 0xe0;
const NETWORK_SHIFT = 5;

const NETWORK_TO_CODE: Record<ClaimPacketNetwork, number> = {
  mainnet: 0,
  testnet: 1,
  devnet: 2,
  local: 3
};

const CODE_TO_NETWORK: Partial<Record<number, ClaimPacketNetwork>> = {
  0: 'mainnet',
  1: 'testnet',
  2: 'devnet',
  3: 'local'
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

const MAX_U32 = 0xffff_ffff;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(encoded: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new ClaimPacketPayloadError('Payload is not valid base64url');
  }
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new ClaimPacketPayloadError('Failed to base64url decode payload');
  }
  if (binary.length === 0 || binary.length > MAX_CLAIM_PAYLOAD_BYTES) {
    throw new ClaimPacketPayloadError(`Decoded payload length out of bounds: ${binary.length}`);
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

class BinaryWriter {
  private readonly chunks: Uint8Array[] = [];
  private byteLength = 0;

  writeU8(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      throw new ClaimPacketPayloadError(`u8 out of range: ${value}`);
    }
    this.chunks.push(Uint8Array.of(value));
    this.byteLength += 1;
  }

  writeU32BE(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > MAX_U32) {
      throw new ClaimPacketPayloadError(`u32 out of range: ${value}`);
    }
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, value, false);
    this.chunks.push(buf);
    this.byteLength += 4;
  }

  writeU64BE(value: bigint): void {
    if (value < 0n || value > MAX_U64) {
      throw new ClaimPacketPayloadError(`u64 out of range: ${value.toString()}`);
    }
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(0, value, false);
    this.chunks.push(buf);
    this.byteLength += 8;
  }

  writeBytes(bytes: Uint8Array): void {
    this.chunks.push(bytes);
    this.byteLength += bytes.length;
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.byteLength);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

class BinaryReader {
  private offset = 0;
  private readonly view: DataView;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  readU8(): number {
    if (this.remaining < 1) throw new ClaimPacketPayloadError('Unexpected EOF reading u8');
    const val = this.bytes[this.offset] ?? 0;
    this.offset += 1;
    return val;
  }

  readU32BE(): number {
    if (this.remaining < 4) throw new ClaimPacketPayloadError('Unexpected EOF reading u32');
    const val = this.view.getUint32(this.offset, false);
    this.offset += 4;
    return val;
  }

  readU64BE(): bigint {
    if (this.remaining < 8) throw new ClaimPacketPayloadError('Unexpected EOF reading u64');
    const val = this.view.getBigUint64(this.offset, false);
    this.offset += 8;
    return val;
  }

  readBytes(len: number): Uint8Array {
    if (len < 0 || this.remaining < len) throw new ClaimPacketPayloadError(`Unexpected EOF reading ${len} bytes`);
    const slice = this.bytes.slice(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }
}

export function encodeClaimPayload(input: Omit<ParsedClaimLinkPayload, 'version' | 'equalSplit'>): Uint8Array {
  const {
    mode,
    network,
    slotCount,
    slotIndex,
    createdAtBlock,
    reclaimHeight,
    senderAccountIdHex,
    faucetIdHex,
    feeDustFaucetIdHex,
    feeDustPerSlot,
    amounts,
    keyBytes,
    memo,
    previewSymbol,
    previewDecimals
  } = input;

  if (!Number.isInteger(slotCount) || slotCount < 1 || slotCount > MAX_RED_PACKET_SLOTS) {
    throw new ClaimPacketPayloadError(`slotCount must be in 1..${MAX_RED_PACKET_SLOTS}`);
  }
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= slotCount) {
    throw new ClaimPacketPayloadError(`slotIndex (${slotIndex}) out of range for slotCount=${slotCount}`);
  }
  if (mode === 'group' && slotIndex !== 0) {
    throw new ClaimPacketPayloadError('Group mode payloads must encode slotIndex=0');
  }
  if (mode === 'individual' && (slotCount !== 1 || slotIndex !== 0)) {
    throw new ClaimPacketPayloadError('Individual mode payloads must encode standalone slotCount=1, slotIndex=0');
  }
  if (amounts.length !== slotCount) {
    throw new ClaimPacketPayloadError(`Expected ${slotCount} amounts, got ${amounts.length}`);
  }
  for (const amount of amounts) {
    if (amount < 1n || amount > MAX_U64) {
      throw new ClaimPacketPayloadError(`Each slot amount must be positive u64, got ${amount.toString()}`);
    }
  }
  if (keyBytes.length !== 16) {
    throw new ClaimPacketPayloadError(`keyBytes must be 16 bytes, got ${keyBytes.length}`);
  }

  const sanitizedMemo = sanitizeClaimMemo(memo);
  const equalSplit = amounts.every(a => a === amounts[0]);
  const hasFeeDust = feeDustFaucetIdHex !== undefined && feeDustPerSlot !== undefined && feeDustPerSlot > 0n;
  const memoBytes = sanitizedMemo ? textEncoder.encode(sanitizedMemo) : undefined;
  if (memoBytes && memoBytes.length > MAX_CLAIM_MEMO_UTF8_BYTES) {
    throw new ClaimPacketPayloadError(`Memo exceeds ${MAX_CLAIM_MEMO_UTF8_BYTES} UTF-8 bytes`);
  }
  const hasMemo = Boolean(memoBytes && memoBytes.length > 0);
  const symbolBytes = previewSymbol ? textEncoder.encode(previewSymbol) : undefined;
  if (symbolBytes && symbolBytes.length > MAX_CLAIM_SYMBOL_UTF8_BYTES) {
    throw new ClaimPacketPayloadError(`Preview symbol exceeds ${MAX_CLAIM_SYMBOL_UTF8_BYTES} UTF-8 bytes`);
  }
  if (
    previewDecimals !== undefined &&
    (!Number.isInteger(previewDecimals) || previewDecimals < 0 || previewDecimals > MAX_CLAIM_PREVIEW_DECIMALS)
  ) {
    throw new ClaimPacketPayloadError(
      `Preview decimals must be an integer between 0 and ${MAX_CLAIM_PREVIEW_DECIMALS}`
    );
  }
  const hasPreviewMeta = Boolean(symbolBytes && symbolBytes.length > 0 && previewDecimals !== undefined);

  const networkCode = NETWORK_TO_CODE[network];
  const flags =
    (mode === 'individual' ? FLAG_INDIVIDUAL_MODE : 0) |
    (hasFeeDust ? FLAG_HAS_FEE_DUST : 0) |
    (hasMemo ? FLAG_HAS_MEMO : 0) |
    (equalSplit ? FLAG_EQUAL_SPLIT : 0) |
    (hasPreviewMeta ? FLAG_HAS_PREVIEW_META : 0) |
    ((networkCode << NETWORK_SHIFT) & NETWORK_MASK);

  const writer = new BinaryWriter();
  writer.writeU8(CLAIM_LINK_VERSION);
  writer.writeU8(flags);
  writer.writeU8(slotCount);
  writer.writeU8(slotIndex);
  writer.writeU32BE(createdAtBlock);
  writer.writeU32BE(reclaimHeight);
  writer.writeBytes(accountHex15ToBytes(senderAccountIdHex));
  writer.writeBytes(accountHex15ToBytes(faucetIdHex));

  if (hasFeeDust) {
    writer.writeBytes(accountHex15ToBytes(feeDustFaucetIdHex!));
    writer.writeU64BE(feeDustPerSlot!);
  }

  if (equalSplit) {
    writer.writeU64BE(amounts[0]!);
  } else {
    for (const amount of amounts) {
      writer.writeU64BE(amount);
    }
  }

  writer.writeBytes(keyBytes);

  if (hasPreviewMeta && symbolBytes && previewDecimals !== undefined) {
    writer.writeU8(previewDecimals);
    writer.writeU8(symbolBytes.length);
    writer.writeBytes(symbolBytes);
  }

  if (hasMemo && memoBytes) {
    writer.writeU8(memoBytes.length);
    writer.writeBytes(memoBytes);
  }

  const body = writer.finish();
  const crc = crc16CcittFalse(body);
  const out = new Uint8Array(body.length + 2);
  out.set(body, 0);
  out[body.length] = (crc >> 8) & 0xff;
  out[body.length + 1] = crc & 0xff;
  return out;
}

export function decodeClaimPayload(bytes: Uint8Array): ParsedClaimLinkPayload {
  if (bytes.length < 46 || bytes.length > MAX_CLAIM_PAYLOAD_BYTES) {
    throw new ClaimPacketPayloadError(`Payload length out of bounds: ${bytes.length}`);
  }
  const body = bytes.subarray(0, bytes.length - 2);
  const expectedCrc = ((bytes[bytes.length - 2]! & 0xff) << 8) | (bytes[bytes.length - 1]! & 0xff);
  if (crc16CcittFalse(body) !== expectedCrc) {
    throw new ClaimPacketPayloadError('Claim link CRC-16 checksum mismatch');
  }
  const reader = new BinaryReader(body);
  const version = reader.readU8();
  if (version !== CLAIM_LINK_VERSION) {
    throw new ClaimPacketPayloadError(`Unsupported claim link version: ${version}`);
  }

  const flags = reader.readU8();
  const mode = (flags & FLAG_INDIVIDUAL_MODE) !== 0 ? 'individual' : 'group';
  const hasFeeDust = (flags & FLAG_HAS_FEE_DUST) !== 0;
  const hasMemo = (flags & FLAG_HAS_MEMO) !== 0;
  const equalSplit = (flags & FLAG_EQUAL_SPLIT) !== 0;
  const hasPreviewMeta = (flags & FLAG_HAS_PREVIEW_META) !== 0;
  const networkCode = (flags & NETWORK_MASK) >> NETWORK_SHIFT;
  const network = CODE_TO_NETWORK[networkCode];
  if (!network) {
    throw new ClaimPacketPayloadError(`Unknown network code in claim link: ${networkCode}`);
  }

  const slotCount = reader.readU8();
  if (slotCount < 1 || slotCount > MAX_RED_PACKET_SLOTS) {
    throw new ClaimPacketPayloadError(`Invalid slotCount: ${slotCount}`);
  }
  const slotIndex = reader.readU8();
  if (slotIndex >= slotCount) {
    throw new ClaimPacketPayloadError(`slotIndex (${slotIndex}) >= slotCount (${slotCount})`);
  }
  if (mode === 'group' && slotIndex !== 0) {
    throw new ClaimPacketPayloadError('Group mode claim link must have slotIndex=0');
  }
  if (mode === 'individual' && (slotCount !== 1 || slotIndex !== 0)) {
    throw new ClaimPacketPayloadError('Individual mode claim link must have standalone slotCount=1, slotIndex=0');
  }

  const createdAtBlock = reader.readU32BE();
  const reclaimHeight = reader.readU32BE();
  const senderAccountIdHex = bytesToAccountHex15(reader.readBytes(15));
  const faucetIdHex = bytesToAccountHex15(reader.readBytes(15));

  let feeDustFaucetIdHex: string | undefined;
  let feeDustPerSlot: bigint | undefined;
  if (hasFeeDust) {
    feeDustFaucetIdHex = bytesToAccountHex15(reader.readBytes(15));
    feeDustPerSlot = reader.readU64BE();
    if (feeDustPerSlot < 1n) {
      throw new ClaimPacketPayloadError('Fee dust per slot must be positive when fee dust flag is set');
    }
  }

  let amounts: bigint[];
  if (equalSplit) {
    const single = reader.readU64BE();
    if (single < 1n) throw new ClaimPacketPayloadError('Slot amount must be >= 1');
    amounts = Array.from({ length: slotCount }, () => single);
  } else {
    amounts = [];
    for (let i = 0; i < slotCount; i++) {
      const value = reader.readU64BE();
      if (value < 1n) throw new ClaimPacketPayloadError('Slot amount must be >= 1');
      amounts.push(value);
    }
  }

  const keyBytes = reader.readBytes(16);

  let previewDecimals: number | undefined;
  let previewSymbol: string | undefined;
  if (hasPreviewMeta) {
    previewDecimals = reader.readU8();
    if (previewDecimals > MAX_CLAIM_PREVIEW_DECIMALS) {
      throw new ClaimPacketPayloadError(`Preview decimals ${previewDecimals} exceed ${MAX_CLAIM_PREVIEW_DECIMALS}`);
    }
    const symbolLen = reader.readU8();
    if (symbolLen === 0 || symbolLen > MAX_CLAIM_SYMBOL_UTF8_BYTES) {
      throw new ClaimPacketPayloadError(`Invalid preview symbol byte length: ${symbolLen}`);
    }
    try {
      previewSymbol = textDecoder.decode(reader.readBytes(symbolLen));
    } catch {
      throw new ClaimPacketPayloadError('Preview symbol is not valid UTF-8');
    }
  }

  let memo: string | undefined;
  if (hasMemo) {
    const memoLen = reader.readU8();
    if (memoLen === 0 || memoLen > MAX_CLAIM_MEMO_UTF8_BYTES) {
      throw new ClaimPacketPayloadError(`Invalid memo byte length: ${memoLen}`);
    }
    try {
      memo = sanitizeClaimMemo(textDecoder.decode(reader.readBytes(memoLen)));
    } catch {
      throw new ClaimPacketPayloadError('Memo is not valid UTF-8');
    }
  }

  if (reader.remaining !== 0) {
    throw new ClaimPacketPayloadError(`Unexpected trailing payload bytes: ${reader.remaining}`);
  }

  return {
    version: 1,
    mode,
    network,
    equalSplit,
    slotCount,
    slotIndex,
    createdAtBlock,
    reclaimHeight,
    senderAccountIdHex,
    faucetIdHex,
    feeDustFaucetIdHex,
    feeDustPerSlot,
    amounts,
    keyBytes,
    memo,
    previewSymbol,
    previewDecimals
  };
}

export function encodeClaimLinkUrl(
  input: Omit<ParsedClaimLinkPayload, 'version' | 'equalSplit'>,
  baseUrl = DEFAULT_CLAIM_LINK_BASE_URL
): string {
  const bytes = encodeClaimPayload(input);
  const encoded = toBase64Url(bytes);
  const cleanBase = baseUrl.replace(/#.*$/, '').replace(/\/+$/, '');
  return `${cleanBase}#v=${CLAIM_LINK_VERSION}&p=${encoded}`;
}

/** Extract query/fragment params from https://bread.miden.xyz/claim#v=1&p=..., miden://claim#..., or #v=1&p=... */
export function extractClaimFragmentParams(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  const hashIdx = trimmed.indexOf('#');
  if (hashIdx !== -1) {
    return trimmed.slice(hashIdx + 1);
  }
  if (trimmed.startsWith('v=')) {
    return trimmed;
  }
  return null;
}

export function parseClaimLinkUrl(rawInput: string): ParsedClaimLinkPayload | null {
  const fragment = extractClaimFragmentParams(rawInput);
  if (!fragment) return null;

  const params = new URLSearchParams(fragment);
  const version = params.get('v');
  const encoded = params.get('p');
  if (version !== String(CLAIM_LINK_VERSION) || !encoded) {
    return null;
  }

  try {
    const bytes = fromBase64Url(encoded);
    return decodeClaimPayload(bytes);
  } catch {
    return null;
  }
}

export function redactClaimUrl(text: string): string {
  return text
    .replace(/(\/claim#[^\s"'<>]+)/gi, '/claim#[REDACTED]')
    .replace(/(#v=\d+&p=)[A-Za-z0-9_-]+/g, '$1[REDACTED]')
    .replace(/([?&]p=)[A-Za-z0-9_-]+/g, '$1[REDACTED]');
}
