// src/shared/encoding/base64.ts
// Pure helpers; no imports, no extension APIs, safe in page/CS/BG/worker.

const B64_CHUNK_SIZE = 0x8000;

// Encode a Uint8Array to base64
export function u8ToB64(u8: Uint8Array): string {
  // Prefer browser builtins (no polyfills)
  if (typeof globalThis.btoa === 'function') {
    const chunks: string[] = [];
    for (let i = 0; i < u8.length; i += B64_CHUNK_SIZE) {
      chunks.push(String.fromCharCode(...u8.subarray(i, i + B64_CHUNK_SIZE)));
    }
    return globalThis.btoa(chunks.join(''));
  }
  // Node/Buffer fallback (won’t be bundled if never executed in browsers)
  const Buf: any = (globalThis as any).Buffer;
  if (Buf) return Buf.from(u8).toString('base64');
  throw new Error('No base64 encoder available in this environment');
}

// Decode base64 to Uint8Array
export function b64ToU8(b64: string): Uint8Array<ArrayBuffer> {
  if (typeof globalThis.atob === 'function') {
    const bin = globalThis.atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const Buf: any = (globalThis as any).Buffer;
  if (Buf) return new Uint8Array(Buf.from(b64, 'base64'));
  throw new Error('No base64 decoder available in this environment');
}

export function bytesToHex(u8: Uint8Array): string {
  let s = '';
  for (let i = 0; i < u8.length; i++) {
    const h = u8[i]!.toString(16).padStart(2, '0');
    s += h;
  }
  return s;
}
