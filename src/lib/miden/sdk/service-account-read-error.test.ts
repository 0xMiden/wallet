import { OperationAbortedError } from '../back/offscreen-codec';
import { StorageStalledError, WalletStorageUnavailableError } from '../storage-health';
import {
  annotateServiceAccountReadOutcome,
  classifyServiceAccountReadError,
  snapshotServiceAccountReadOutcome,
  validateServiceAccountReadErrorOutcome
} from './service-account-read-error';
import { WasmClientPoisonedError } from './wasm-client-poison';

describe('classifyServiceAccountReadError', () => {
  it('classifies lock evictions from poisoned errors', () => {
    expect(classifyServiceAccountReadError(new WasmClientPoisonedError('watchdog'))).toBe('lock_evicted');
  });

  it('classifies offscreen aborts and gives kill errors precedence over inner faults', () => {
    const aborted = new OperationAbortedError('op-1', 'deadline');
    expect(classifyServiceAccountReadError(aborted)).toBe('offscreen_aborted');

    const wrappedTrap = new WasmClientPoisonedError('realm-error', new WebAssembly.RuntimeError('trap'));
    expect(classifyServiceAccountReadError(wrappedTrap)).toBe('lock_evicted');

    const wrappedStorage = new OperationAbortedError('op-2', 'doc-closed');
    Object.defineProperty(wrappedStorage, 'cause', { value: new StorageStalledError() });
    expect(classifyServiceAccountReadError(wrappedStorage)).toBe('offscreen_aborted');

    const poisonedCause = new Error('outer wrapper', { cause: new WasmClientPoisonedError('watchdog') });
    expect(classifyServiceAccountReadError(poisonedCause)).toBe('lock_evicted');
  });

  it('classifies client termination, wasm traps, storage unavailability, and storage stalls', () => {
    expect(classifyServiceAccountReadError(new Error('Client terminated'))).toBe('client_terminated');
    expect(classifyServiceAccountReadError(new Error('WebClient terminated'))).toBe('client_terminated');
    expect(classifyServiceAccountReadError(new WebAssembly.RuntimeError('unreachable'))).toBe('wasm_trap');
    expect(classifyServiceAccountReadError(Object.assign(new Error('trap'), { name: 'RuntimeError' }))).toBe(
      'wasm_trap'
    );
    expect(classifyServiceAccountReadError(new WalletStorageUnavailableError())).toBe('storage_unavailable');
    expect(classifyServiceAccountReadError(new StorageStalledError())).toBe('storage_stalled');
  });

  it('never infers missing_local from error text and falls back to read_rejected', () => {
    expect(classifyServiceAccountReadError(new Error('Account not found in local storage'))).toBe('read_rejected');
    expect(classifyServiceAccountReadError(new Error('Guardian account x not found in local client'))).toBe(
      'read_rejected'
    );
    expect(classifyServiceAccountReadError('raw string error')).toBe('read_rejected');
    expect(classifyServiceAccountReadError(null)).toBe('read_rejected');
    expect(classifyServiceAccountReadError(undefined)).toBe('read_rejected');
  });

  it('handles hostile getters, revoked proxies, and unbounded cause chains safely', () => {
    const hostileName = {};
    Object.defineProperty(hostileName, 'name', {
      get() {
        throw new Error('boom');
      }
    });
    expect(classifyServiceAccountReadError(hostileName)).toBe('read_rejected');

    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(classifyServiceAccountReadError(proxy)).toBe('read_rejected');

    let depth = 0;
    const makeDeep = (): object => {
      const node: { cause?: object } = {};
      Object.defineProperty(node, 'cause', {
        get() {
          depth++;
          return depth < 200 ? makeDeep() : new WalletStorageUnavailableError();
        }
      });
      return node;
    };
    expect(classifyServiceAccountReadError(makeDeep())).toBe('read_rejected');
    expect(depth).toBeLessThanOrEqual(64);
  });

  it('validates and consumes closed offscreen outcomes on root errors only', () => {
    const allowed = [
      'lock_evicted',
      'offscreen_aborted',
      'storage_unavailable',
      'storage_stalled',
      'client_terminated',
      'wasm_trap',
      'read_rejected'
    ] as const;
    for (const outcome of allowed) {
      expect(validateServiceAccountReadErrorOutcome(outcome)).toBe(outcome);
      const err = new Error(`Offscreen call 'getAccount' failed: details`);
      annotateServiceAccountReadOutcome(err, outcome);
      expect(snapshotServiceAccountReadOutcome(err)).toBe(outcome);
      expect(classifyServiceAccountReadError(err)).toBe(outcome);
    }

    expect(validateServiceAccountReadErrorOutcome('missing_local')).toBeUndefined();
    expect(validateServiceAccountReadErrorOutcome('unknown')).toBeUndefined();
    expect(validateServiceAccountReadErrorOutcome(null)).toBeUndefined();
    expect(validateServiceAccountReadErrorOutcome({ toString: () => 'wasm_trap' })).toBeUndefined();

    const overwritten = new Error('offscreen');
    annotateServiceAccountReadOutcome(overwritten, 'wasm_trap');
    annotateServiceAccountReadOutcome(overwritten, 'missing_local');
    expect(snapshotServiceAccountReadOutcome(overwritten)).toBeUndefined();
    expect(classifyServiceAccountReadError(overwritten)).toBe('read_rejected');

    const root = new Error('offscreen trap');
    annotateServiceAccountReadOutcome(root, 'wasm_trap');
    const inherited = Object.create(root) as Error;
    expect(snapshotServiceAccountReadOutcome(inherited)).toBeUndefined();
    expect(classifyServiceAccountReadError(inherited)).toBe('read_rejected');
    const wrapped = new Error('outer wrapper', { cause: root });
    expect(snapshotServiceAccountReadOutcome(wrapped)).toBeUndefined();
    expect(classifyServiceAccountReadError(wrapped)).toBe('read_rejected');

    // Local kill wrappers take precedence over an attached offscreen outcome.
    const poisoned = new WasmClientPoisonedError('watchdog');
    annotateServiceAccountReadOutcome(poisoned, 'wasm_trap');
    expect(classifyServiceAccountReadError(poisoned)).toBe('lock_evicted');

    const aborted = new OperationAbortedError('op-3', 'deadline');
    annotateServiceAccountReadOutcome(aborted, 'client_terminated');
    expect(classifyServiceAccountReadError(aborted)).toBe('offscreen_aborted');

    const poisonedCause = new Error('outer', { cause: new WasmClientPoisonedError('watchdog') });
    annotateServiceAccountReadOutcome(poisonedCause, 'wasm_trap');
    expect(classifyServiceAccountReadError(poisonedCause)).toBe('lock_evicted');

    // A generic offscreen read_rejected does not mask a structural fault link.
    const storageError = new WalletStorageUnavailableError();
    annotateServiceAccountReadOutcome(storageError, 'read_rejected');
    expect(classifyServiceAccountReadError(storageError)).toBe('storage_unavailable');

    const stalledCause = new Error('outer', { cause: new StorageStalledError() });
    annotateServiceAccountReadOutcome(stalledCause, 'read_rejected');
    expect(classifyServiceAccountReadError(stalledCause)).toBe('storage_stalled');

    // Primitives are safely ignored.
    annotateServiceAccountReadOutcome('primitive', 'wasm_trap');
    expect(snapshotServiceAccountReadOutcome('primitive')).toBeUndefined();
  });
});
