/**
 * Loads and verifies the pinned claim_packet MASM note script from
 * `public/bread-links/note-scripts.json`.
 */

import { NoteScript } from '@miden-sdk/miden-sdk/lazy';

import { ensureSdkWasmReady } from 'lib/miden-chain/constants';

import { ClaimPacketScriptAssetError, ClaimPacketScriptMismatchError } from './errors';
import {
  CLAIM_LINKS_NOTE_SCRIPTS_ASSET_PATH,
  CLAIM_PACKET_SCRIPT_BYTE_LENGTH,
  CLAIM_PACKET_SCRIPT_ROOT_HEX
} from './note-script-roots';

const CLAIM_PACKET_LABEL = 'claimPacket';

interface SerializedNoteScript {
  root: string;
  byteLength: number;
  serializedBase64: string;
}

let claimPacketBytesPromise: Promise<Uint8Array> | undefined;

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSerializedNoteScript(value: unknown): value is SerializedNoteScript {
  if (!isRecord(value)) return false;
  return (
    typeof value.root === 'string' && typeof value.byteLength === 'number' && typeof value.serializedBase64 === 'string'
  );
}

function parseClaimPacketAsset(value: unknown): SerializedNoteScript {
  if (!isRecord(value)) {
    throw new ClaimPacketScriptAssetError('the asset is not a JSON object');
  }
  const entry = value.claimPacket;
  if (!isSerializedNoteScript(entry)) {
    throw new ClaimPacketScriptAssetError('the "claimPacket" entry is missing or malformed');
  }
  if (entry.root.toLowerCase() !== CLAIM_PACKET_SCRIPT_ROOT_HEX.toLowerCase()) {
    throw new ClaimPacketScriptMismatchError(CLAIM_PACKET_SCRIPT_ROOT_HEX, entry.root, CLAIM_PACKET_LABEL);
  }
  if (entry.byteLength !== CLAIM_PACKET_SCRIPT_BYTE_LENGTH) {
    throw new ClaimPacketScriptAssetError(
      `the "claimPacket" entry declares ${entry.byteLength} bytes, expected ${CLAIM_PACKET_SCRIPT_BYTE_LENGTH}`
    );
  }
  return entry;
}

function resolveNoteScriptsAssetUrl(): string {
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function') {
    const resolved = chrome.runtime.getURL(CLAIM_LINKS_NOTE_SCRIPTS_ASSET_PATH);
    return resolved.includes('://') || resolved.startsWith('/') ? resolved : `/${resolved}`;
  }
  return `/${CLAIM_LINKS_NOTE_SCRIPTS_ASSET_PATH}`;
}

async function fetchVerifiedClaimPacketBytes(captureFirstScript: (script: NoteScript) => void): Promise<Uint8Array> {
  const url = resolveNoteScriptsAssetUrl();
  const response = await fetch(url);
  if (!response.ok) {
    throw new ClaimPacketScriptAssetError(`HTTP ${response.status} for ${url}`);
  }
  const entry = parseClaimPacketAsset(await response.json());
  const bytes = base64ToBytes(entry.serializedBase64);
  if (bytes.length !== CLAIM_PACKET_SCRIPT_BYTE_LENGTH) {
    throw new ClaimPacketScriptAssetError(
      `the "claimPacket" payload decodes to ${bytes.length} bytes, expected ${CLAIM_PACKET_SCRIPT_BYTE_LENGTH}`
    );
  }
  await ensureSdkWasmReady();
  const script = NoteScript.deserialize(bytes);
  const actualRoot = script.root().toHex().toLowerCase();
  const expectedRoot = CLAIM_PACKET_SCRIPT_ROOT_HEX.toLowerCase();
  if (actualRoot !== expectedRoot) {
    script.free();
    throw new ClaimPacketScriptMismatchError(expectedRoot, actualRoot, CLAIM_PACKET_LABEL);
  }
  captureFirstScript(script);
  return bytes;
}

/**
 * Deserialize the claim_packet note script and verify its MAST root matches the
 * pinned root. Returns a fresh `NoteScript` per call because SDK builders move
 * the handle into WASM memory.
 */
export async function loadClaimPacketScript(): Promise<NoteScript> {
  if (claimPacketBytesPromise) {
    const bytes = await claimPacketBytesPromise;
    return NoteScript.deserialize(bytes);
  }

  let firstScript: NoteScript | undefined;
  const pendingBytes = fetchVerifiedClaimPacketBytes(script => {
    firstScript = script;
  }).catch(error => {
    if (claimPacketBytesPromise === pendingBytes) {
      claimPacketBytesPromise = undefined;
    }
    throw error;
  });
  claimPacketBytesPromise = pendingBytes;

  const bytes = await pendingBytes;
  return firstScript ?? NoteScript.deserialize(bytes);
}

/** Clear cached verified script bytes (tests only). */
export function resetClaimPacketScriptCacheForTests(): void {
  claimPacketBytesPromise = undefined;
}
