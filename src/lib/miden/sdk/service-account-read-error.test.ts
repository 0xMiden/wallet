import { OperationAbortedError } from '../back/offscreen-codec';
import { StorageStalledError, WalletStorageUnavailableError } from '../storage-health';
import { markLockEvictedError } from './sdk-error-code';
import { classifyServiceAccountReadError } from './service-account-read-error';
import { WasmClientPoisonedError } from './wasm-client-poison';

describe('classifyServiceAccountReadError', () => {
  it('classifies lock evictions from poisoned errors or marked links', () => {
    expect(classifyServiceAccountReadError(new WasmClientPoisonedError('watchdog'))).toBe('lock_evicted');
    const marked = new Error('evicted hold');
    markLockEvictedError(marked);
    expect(classifyServiceAccountReadError(marked)).toBe('lock_evicted');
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
});
