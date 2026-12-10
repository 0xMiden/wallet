import { ClaimPacketScriptAssetError, ClaimPacketScriptMismatchError } from './errors';
import {
  CLAIM_LINKS_NOTE_SCRIPTS_ASSET_PATH,
  CLAIM_PACKET_SCRIPT_BYTE_LENGTH,
  CLAIM_PACKET_SCRIPT_ROOT_HEX
} from './note-script-roots';
import { loadClaimPacketScript, resetClaimPacketScriptCacheForTests } from './script';

let mockDeserializedRoot = CLAIM_PACKET_SCRIPT_ROOT_HEX;
const mockFree = jest.fn();

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  NoteScript: {
    deserialize: jest.fn(() => ({
      root: () => ({ toHex: () => mockDeserializedRoot }),
      free: mockFree
    }))
  }
}));

jest.mock('lib/miden-chain/constants', () => ({
  ensureSdkWasmReady: jest.fn(async () => undefined)
}));

function fakeAssetBytesBase64(length = CLAIM_PACKET_SCRIPT_BYTE_LENGTH): string {
  const bytes = new Uint8Array(length);
  bytes.set([0x4d, 0x41, 0x53, 0x54]);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

describe('claim-links script loader', () => {
  const origFetch = global.fetch;

  beforeEach(() => {
    resetClaimPacketScriptCacheForTests();
    mockDeserializedRoot = CLAIM_PACKET_SCRIPT_ROOT_HEX;
    mockFree.mockClear();
  });

  afterEach(() => {
    global.fetch = origFetch;
  });

  it('fetches, verifies, and caches claimPacket script', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        claimPacket: {
          root: CLAIM_PACKET_SCRIPT_ROOT_HEX,
          byteLength: CLAIM_PACKET_SCRIPT_BYTE_LENGTH,
          serializedBase64: fakeAssetBytesBase64()
        }
      })
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const [first, second] = await Promise.all([loadClaimPacketScript(), loadClaimPacketScript()]);
    const third = await loadClaimPacketScript();
    expect(first.root().toHex()).toBe(CLAIM_PACKET_SCRIPT_ROOT_HEX);
    expect(second.root().toHex()).toBe(CLAIM_PACKET_SCRIPT_ROOT_HEX);
    expect(third.root().toHex()).toBe(CLAIM_PACKET_SCRIPT_ROOT_HEX);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(`/${CLAIM_LINKS_NOTE_SCRIPTS_ASSET_PATH}`);
  });

  it('rejects HTTP errors, bad JSON shape, length mismatches, and MAST root mismatches without caching failure', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 503 })) as unknown as typeof fetch;
    await expect(loadClaimPacketScript()).rejects.toThrow(ClaimPacketScriptAssetError);

    global.fetch = jest.fn(async () => ({ ok: true, json: async () => null })) as unknown as typeof fetch;
    await expect(loadClaimPacketScript()).rejects.toThrow(ClaimPacketScriptAssetError);

    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ claimPacket: null })
    })) as unknown as typeof fetch;
    await expect(loadClaimPacketScript()).rejects.toThrow(ClaimPacketScriptAssetError);

    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ claimPacket: { root: 'wrong', byteLength: 10, serializedBase64: 'AA==' } })
    })) as unknown as typeof fetch;
    await expect(loadClaimPacketScript()).rejects.toThrow(ClaimPacketScriptMismatchError);

    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        claimPacket: { root: CLAIM_PACKET_SCRIPT_ROOT_HEX, byteLength: 10, serializedBase64: 'AA==' }
      })
    })) as unknown as typeof fetch;
    await expect(loadClaimPacketScript()).rejects.toThrow(ClaimPacketScriptAssetError);

    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        claimPacket: {
          root: CLAIM_PACKET_SCRIPT_ROOT_HEX,
          byteLength: CLAIM_PACKET_SCRIPT_BYTE_LENGTH,
          serializedBase64: fakeAssetBytesBase64(16)
        }
      })
    })) as unknown as typeof fetch;
    await expect(loadClaimPacketScript()).rejects.toThrow(ClaimPacketScriptAssetError);

    mockDeserializedRoot = '0xdeadbeef';
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        claimPacket: {
          root: CLAIM_PACKET_SCRIPT_ROOT_HEX,
          byteLength: CLAIM_PACKET_SCRIPT_BYTE_LENGTH,
          serializedBase64: fakeAssetBytesBase64()
        }
      })
    })) as unknown as typeof fetch;
    await expect(loadClaimPacketScript()).rejects.toThrow(ClaimPacketScriptMismatchError);
    expect(mockFree).toHaveBeenCalled();

    // Recovery succeeds after failure was not cached; chrome.runtime.getURL with extension scheme is preserved
    const origChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        getURL: (rel: string) => `chrome-extension://ext-id/${rel}`
      }
    };
    try {
      mockDeserializedRoot = CLAIM_PACKET_SCRIPT_ROOT_HEX;
      const recovered = await loadClaimPacketScript();
      expect(recovered.root().toHex()).toBe(CLAIM_PACKET_SCRIPT_ROOT_HEX);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringMatching(/^chrome-extension:\/\/ext-id\//));
    } finally {
      (globalThis as { chrome?: unknown }).chrome = origChrome;
    }

    // Without chrome runtime API, falls back to root-relative URL
    resetClaimPacketScriptCacheForTests();
    (globalThis as { chrome?: unknown }).chrome = undefined;
    try {
      await loadClaimPacketScript();
      expect(global.fetch).toHaveBeenCalledWith(`/${CLAIM_LINKS_NOTE_SCRIPTS_ASSET_PATH}`);
    } finally {
      (globalThis as { chrome?: unknown }).chrome = origChrome;
    }
  });
});
