import { OperationAbortedError } from 'lib/miden/back/offscreen-codec';
import { StorageStalledError, WalletStorageUnavailableError } from 'lib/miden/storage-health';
import { annotatePreflightSyncError } from 'lib/telemetry/state-conflict-diagnostics';

import { classifyPreflightSyncError } from './preflight-sync-error';
import { WasmClientPoisonedError } from './wasm-client-poison';

describe('classifyPreflightSyncError', () => {
  it('prioritizes lock evictions and offscreen aborts over inner causes', () => {
    const inner = new Error('request timed out');
    expect(classifyPreflightSyncError(new WasmClientPoisonedError('watchdog', inner))).toBe('lock_watchdog');
    expect(classifyPreflightSyncError(new WasmClientPoisonedError('realm-error', inner))).toBe('lock_realm_error');
    const missingReasonPoison = Object.assign(new Error('poison'), { name: 'WasmClientPoisonedError' });
    expect(classifyPreflightSyncError(missingReasonPoison)).toBe('other');
    const unknownReasonPoison = Object.assign(new Error('poison'), {
      name: 'WasmClientPoisonedError',
      reason: 'unknown'
    });
    expect(classifyPreflightSyncError(unknownReasonPoison)).toBe('other');
    const throwingReasonPoison = Object.assign(new Error('poison'), { name: 'WasmClientPoisonedError' });
    Object.defineProperty(throwingReasonPoison, 'reason', {
      get: () => {
        throw new Error('boom');
      }
    });
    expect(classifyPreflightSyncError(throwingReasonPoison)).toBe('other');
    expect(classifyPreflightSyncError(new OperationAbortedError('op-1', 'deadline'))).toBe('offscreen_deadline');
    expect(classifyPreflightSyncError(new OperationAbortedError('op-2', 'deadline-no-kill'))).toBe(
      'offscreen_deadline'
    );
    expect(classifyPreflightSyncError(new OperationAbortedError('op-3', 'doc-closed'))).toBe('offscreen_doc_closed');
    expect(classifyPreflightSyncError(new OperationAbortedError('op-4', 'transport'))).toBe('offscreen_transport');
    expect(classifyPreflightSyncError(new OperationAbortedError('op-5', 'unexpected'))).toBe('other');
    expect(
      classifyPreflightSyncError(new Error('wrapped', { cause: new WasmClientPoisonedError('watchdog', inner) }))
    ).toBe('lock_watchdog');
  });

  it('prefers validated offscreen IPC annotations ahead of bare rebuilt Error text', () => {
    const rebuilt = new Error("Offscreen call 'syncState' failed: opaque failure");
    annotatePreflightSyncError(rebuilt, 'wasm_trap');
    expect(classifyPreflightSyncError(rebuilt)).toBe('wasm_trap');

    const killed = new OperationAbortedError('op-kill', 'doc-closed');
    annotatePreflightSyncError(killed, 'network');
    expect(classifyPreflightSyncError(killed)).toBe('offscreen_doc_closed');

    const wrapper = new Error('outer', { cause: rebuilt });
    expect(classifyPreflightSyncError(wrapper)).toBe('other');
  });

  it('classifies terminated clients, traps, storage errors, timeout, network, grpc, and fallback', () => {
    expect(classifyPreflightSyncError(new Error('WebClient terminated'))).toBe('client_terminated');
    expect(classifyPreflightSyncError(new WebAssembly.RuntimeError('unreachable'))).toBe('wasm_trap');
    const reconstructedTrap = new Error('memory access out of bounds');
    reconstructedTrap.name = 'RuntimeError';
    expect(classifyPreflightSyncError(reconstructedTrap)).toBe('wasm_trap');
    expect(classifyPreflightSyncError(new WalletStorageUnavailableError())).toBe('storage');
    expect(classifyPreflightSyncError(new StorageStalledError())).toBe('storage');
    expect(classifyPreflightSyncError(new Error('wrapper', { cause: new WalletStorageUnavailableError() }))).toBe(
      'storage'
    );
    expect(classifyPreflightSyncError(new Error('request timed out'))).toBe('timeout');
    expect(classifyPreflightSyncError(new Error('Failed to fetch'))).toBe('network');
    expect(classifyPreflightSyncError(new Error('grpc request failed for sync_state: Miden node is unavailable'))).toBe(
      'grpc'
    );
    expect(classifyPreflightSyncError(new Error('RPC error: connection reset'))).toBe('grpc');
    expect(classifyPreflightSyncError(new Error('IndexedDB quota exceeded'))).toBe('storage');
    expect(classifyPreflightSyncError(new Error('something completely unexpected'))).toBe('other');
    expect(classifyPreflightSyncError('plain network failure')).toBe('network');
    expect(classifyPreflightSyncError(null)).toBe('other');
  });

  it('never throws on hostile proxies or cyclic cause chains', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile getter');
        },
        has() {
          throw new Error('hostile has');
        }
      }
    );
    expect(classifyPreflightSyncError(hostile)).toBe('other');

    const cycle: Error & { cause?: unknown } = new Error('loop');
    cycle.cause = cycle;
    expect(classifyPreflightSyncError(cycle)).toBe('other');
  });
});
