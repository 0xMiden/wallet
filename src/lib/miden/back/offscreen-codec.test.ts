/**
 * Unit tests for the shared offscreen IPC codec (issue #260, slice 1).
 *
 * Pure functions, no chrome / SDK / WASM — just the wire-format contract that
 * both the SW-side proxy and the offscreen dispatch table depend on.
 */

import type { EndpointState } from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';

import {
  OFFSCREEN_CALL,
  OFFSCREEN_STAGE_EVENT,
  OFFSCREEN_TARGET,
  OperationAbortedError,
  SW_TARGET,
  b64ToBytes,
  bytesToB64,
  decodeArg,
  encodeArg,
  isOffscreenReconstructedErrorName,
  isOperationAbortedError,
  OFFSCREEN_RECONSTRUCTED_ERROR_NAMES,
  type OffscreenCallRequest
} from './offscreen-codec';

describe('offscreen-codec — base64 round-trip', () => {
  it('round-trips a small byte array', () => {
    const bytes = new Uint8Array([0, 1, 2, 254, 255]);
    expect(Array.from(b64ToBytes(bytesToB64(bytes)))).toEqual([0, 1, 2, 254, 255]);
  });

  it('round-trips an empty array', () => {
    expect(bytesToB64(new Uint8Array([]))).toBe('');
    expect(b64ToBytes('').length).toBe(0);
  });

  it('chunk-encodes payloads larger than the 0x8000 chunk window', () => {
    const big = new Uint8Array(0x9000).fill(0x42);
    const decoded = b64ToBytes(bytesToB64(big));
    expect(decoded.length).toBe(0x9000);
    expect(decoded[0]).toBe(0x42);
    expect(decoded[0x9000 - 1]).toBe(0x42);
  });
});

describe('offscreen-codec — argument encoding', () => {
  it('encodes a string scalar as a JSON-tagged arg and decodes it back', () => {
    const encoded = encodeArg('mtst1qqaccountid');
    expect(encoded.startsWith('s:')).toBe(true);
    expect(decodeArg(encoded)).toBe('mtst1qqaccountid');
  });

  it('round-trips numbers, booleans, null and plain objects', () => {
    for (const v of [0, 42, -1, true, false, null, { a: 1, b: ['x'] }]) {
      expect(decodeArg(encodeArg(v))).toEqual(v);
    }
  });

  it('normalizes undefined to null (JSON has no undefined)', () => {
    expect(decodeArg(encodeArg(undefined))).toBeNull();
  });

  it('encodes a Uint8Array as a base64-tagged arg and decodes it back to bytes', () => {
    const encoded = encodeArg(new Uint8Array([9, 8, 7]));
    expect(encoded.startsWith('b:')).toBe(true);
    const decoded = decodeArg(encoded);
    expect(decoded).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded as Uint8Array)).toEqual([9, 8, 7]);
  });

  it('encodes an ArrayBuffer as bytes', () => {
    const buf = new Uint8Array([1, 2, 3]).buffer;
    const decoded = decodeArg(encodeArg(buf));
    expect(Array.from(decoded as Uint8Array)).toEqual([1, 2, 3]);
  });

  it('throws on an untagged / unrecognized arg', () => {
    expect(() => decodeArg('x:garbage')).toThrow(/unrecognized argument tag/);
  });
});

describe('offscreen-codec — envelope + error', () => {
  it('exposes the stable discriminators', () => {
    expect(OFFSCREEN_TARGET).toBe('offscreen');
    expect(OFFSCREEN_CALL).toBe('OFFSCREEN_CALL');
    expect(SW_TARGET).toBe('sw');
    expect(OFFSCREEN_STAGE_EVENT).toBe('OFFSCREEN_STAGE_EVENT');
  });

  // NOTE: there is deliberately no `OffscreenStageEvent` envelope test here. The
  // envelope has no encoder — the producer builds the object literal directly — so a
  // test that builds one itself and reads its own fields back can only fail if the
  // discriminators change, which the test above already covers. Its runtime shape is
  // pinned where it is actually produced and consumed: `offscreen/main.test.ts`
  // asserts the posted `{target, type, op_id, stage}` for both the send and the
  // guardian leaf, and `miden-client-proxy.test.ts` asserts the SW replays it.

  it('an OffscreenCallRequest carries its op_id, method, args, deadline and endpoint state', () => {
    // The offscreen realm has no extension storage, so the network it runs on is this state (#1482).
    const endpoints: EndpointState = {
      override: {
        rpcUrl: 'https://rpc.example',
        proverUrl: '',
        noteTransportUrl: '',
        faucetUrl: '',
        faucetApiUrl: '',
        explorerUrl: '',
        guardianUrl: '',
        allowNoGuardian: false,
        networkName: MIDEN_NETWORK_NAME.MAINNET,
        presetName: 'custom'
      },
      feeFaucetId: '0xfee'
    };
    const req: OffscreenCallRequest = {
      target: OFFSCREEN_TARGET,
      type: OFFSCREEN_CALL,
      op_id: 'op-1',
      method: 'getAccount',
      argsB64: [encodeArg('acc')],
      deadline_ms: 15_000,
      endpoints
    };
    expect(decodeArg(req.argsB64[0]!)).toBe('acc');
    expect(req.deadline_ms).toBe(15_000);
    // chrome.runtime messages cross as JSON.
    expect(JSON.parse(JSON.stringify(req)).endpoints).toEqual(endpoints);
  });

  it('OperationAbortedError carries op_id + reason and is an Error', () => {
    const err = new OperationAbortedError('op-9', 'deadline');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('OperationAbortedError');
    expect(err.op_id).toBe('op-9');
    expect(err.reason).toBe('deadline');
    expect(err.message).toContain('op-9');
    expect(err.message).toContain('deadline');
  });

  it('isOperationAbortedError matches a real instance and a name-tagged shape, rejects everything else', () => {
    // Prototype match.
    expect(isOperationAbortedError(new OperationAbortedError('op-1', 'deadline'))).toBe(true);
    // Prototype lost but the name tag survives (e.g. re-thrown across a boundary).
    expect(isOperationAbortedError({ name: 'OperationAbortedError' })).toBe(true);
    // Non-matches: a plain error, a differently-named object, and non-objects.
    expect(isOperationAbortedError(new Error('nope'))).toBe(false);
    expect(isOperationAbortedError({ name: 'SomethingElse' })).toBe(false);
    expect(isOperationAbortedError(null)).toBe(false);
    expect(isOperationAbortedError('OperationAbortedError')).toBe(false);
    expect(isOperationAbortedError(undefined)).toBe(false);
  });

  it('isOffscreenReconstructedErrorName matches exactly the shared nine reconstructed error names', () => {
    expect(OFFSCREEN_RECONSTRUCTED_ERROR_NAMES).toHaveLength(9);
    for (const name of OFFSCREEN_RECONSTRUCTED_ERROR_NAMES) {
      expect(isOffscreenReconstructedErrorName(name)).toBe(true);
    }
    for (const bad of ['Error', 'TypeError', '', null, undefined, 42, { name: 'StaleProofError' }]) {
      expect(isOffscreenReconstructedErrorName(bad)).toBe(false);
    }
  });
});
