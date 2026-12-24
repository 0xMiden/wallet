/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ALLOCATOR, body, epochBody } from './harness';
import { MAX_NEW_RELEASES, QUOTA_WINDOW_MS, type Quota } from '../src/quota';
import {
  MAX_WAITING,
  MAX_WASM_BYTES,
  RELEASE_LIMIT_MS,
  ReleaserCore,
  VALIDATE_WAIT_MS,
  type Operations,
  type Session
} from '../src/releaser';
import type { CheckResult, NoteSight, ReleaseResult } from '../src/types';

const MINUTE = 60_000;
const allow = async (): Promise<boolean> => true;
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

/** Each instance is a number, so a test sees when the Releaser takes a new one. */
class FakeSession implements Session<number> {
  made = 0;
  cleared = 0;
  bytes = 0;
  private current: number | null = null;
  private readonly listeners = new Set<() => void>();

  async acquire(): Promise<number> {
    this.current ??= this.made += 1;
    return this.current;
  }
  drop(): void {
    this.current = null;
  }
  clearDatabases(): void {
    this.cleared += 1;
  }
  wasmBytes(): number {
    return this.bytes;
  }
  watchTraps(onTrap: () => void): () => void {
    this.listeners.add(onTrap);
    return () => this.listeners.delete(onTrap);
  }
  trap(): void {
    for (const listener of this.listeners) listener();
  }
}

function setup(changes: Partial<Operations<number>> = {}) {
  const used: number[] = [];
  const operations: Operations<number> = {
    validate: sdk => {
      used.push(sdk);
      return true;
    },
    release: async (_sdk, _payload, permit): Promise<ReleaseResult> =>
      (await permit(120)) ? { kind: 'submitted', expirationBlock: 120 } : { kind: 'unavailable' },
    check: async (sdk): Promise<CheckResult> => {
      used.push(sdk);
      return { kind: 'pending', tip: 1 };
    },
    look: async (): Promise<NoteSight> => 'present',
    ...changes
  };
  const session = new FakeSession();
  let quota: Quota | null = null;
  const store = {
    read: () => quota,
    write: (next: Quota) => {
      quota = next;
    }
  };
  // A new core over the same store is a restart of the object.
  const start = () => new ReleaserCore(session, operations, store, () => Date.now());
  return { session, used, core: start(), start };
}

const soon = () => Date.now() + 4 * MINUTE;

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('ReleaserCore', () => {
  it('runs one operation at a time and keeps the instance', async () => {
    let running = 0;
    let most = 0;
    const { core, session } = setup({
      check: async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise(resolve => setTimeout(resolve, 100));
        running -= 1;
        return { kind: 'pending', tip: 1 };
      }
    });
    const all = Promise.all([core.check(body()), core.check(body()), core.check(body())]);
    await jest.advanceTimersByTimeAsync(400);
    expect(await all).toHaveLength(3);
    expect(most).toBe(1);
    expect(session).toMatchObject({ made: 1, cleared: 3 });
  });

  it('stops a try that hangs, takes a new instance, and runs the next operation', async () => {
    const { core, session, used } = setup({ release: () => never() });
    const stuck = core.release(body(), soon(), allow);
    const next = core.check(body());
    await jest.advanceTimersByTimeAsync(RELEASE_LIMIT_MS);
    expect(await stuck).toEqual({ kind: 'unavailable' });
    expect(await next).toEqual({ kind: 'pending', tip: 1 });
    expect(session.made).toBe(2);
    expect(used).toEqual([2]);
  });

  it('reports an unknown result when a try stops after its submit started', async () => {
    const { core } = setup({
      release: async (_sdk, _payload, permit) => {
        await permit(120);
        return never();
      }
    });
    const stuck = core.release(body(), soon(), allow);
    await jest.advanceTimersByTimeAsync(RELEASE_LIMIT_MS);
    expect(await stuck).toEqual({ kind: 'unknown', expirationBlock: 120, refused: false });
  });

  it('gives a stopped try no permission to submit', async () => {
    const answers: boolean[] = [];
    const { core } = setup({
      release: async (_sdk, _payload, permit) => {
        await new Promise(resolve => setTimeout(resolve, RELEASE_LIMIT_MS + 1_000));
        answers.push(await permit(120));
        return { kind: 'unavailable' };
      }
    });
    const stuck = core.release(body(), Date.now() + 10 * MINUTE, allow);
    await jest.advanceTimersByTimeAsync(RELEASE_LIMIT_MS + 2_000);
    expect(await stuck).toEqual({ kind: 'unavailable' });
    expect(answers).toEqual([false]);
  });

  it('does not submit when the Release says no, or cannot answer', async () => {
    const { core } = setup();
    expect(await core.release(body(), soon(), async () => false)).toEqual({ kind: 'unavailable' });
    const lost = async (): Promise<boolean> => {
      throw new Error('The Release was reset');
    };
    expect(await core.release(body(), soon(), lost)).toEqual({ kind: 'unavailable' });
  });

  it('gives the values of Epoch to the operations', async () => {
    const seen: unknown[] = [];
    const { core } = setup({
      validate: (_sdk, _payload, allocatorId) => {
        seen.push(allocatorId);
        return true;
      },
      release: async (_sdk, _payload, _permit, terms) => {
        seen.push(terms);
        return { kind: 'late' };
      }
    });
    const terms = { allocatorId: ALLOCATOR, lastBlock: 7 };
    expect(await core.validate(epochBody(), ALLOCATOR)).toBe('valid');
    expect(await core.release(epochBody(), soon(), allow, terms)).toEqual({ kind: 'late' });
    expect(seen).toEqual([ALLOCATOR, terms]);
  });

  it('takes a new instance after a trap, also for a trap that leaves the operation without an end', async () => {
    const thrown = setup({
      validate: () => {
        throw new WebAssembly.RuntimeError('unreachable');
      }
    });
    expect(await thrown.core.validate(body())).toBe('busy');
    await thrown.core.check(body());
    expect(thrown.used).toEqual([2]);

    const abandoned = setup({ release: () => never() });
    const stuck = abandoned.core.release(body(), soon(), allow);
    await jest.advanceTimersByTimeAsync(10);
    abandoned.session.trap();
    expect(await stuck).toEqual({ kind: 'unavailable' });
    await abandoned.core.check(body());
    expect(abandoned.used).toEqual([2]);
  });

  it('takes a new instance when the memory is too large', async () => {
    const { core, session, used } = setup();
    session.bytes = MAX_WASM_BYTES + 1;
    await core.check(body());
    await core.check(body());
    expect(used).toEqual([1, 2]);
  });

  it('lets a validation go before waiting checks, and gives busy after a long wait or in a full queue', async () => {
    const order: string[] = [];
    const { core } = setup({
      release: () => never(),
      validate: () => {
        order.push('validate');
        return true;
      },
      check: async () => {
        order.push('check');
        return { kind: 'pending', tip: 1 };
      }
    });
    const stuck = core.release(body(), soon(), allow);
    const late = core.validate(body());
    await jest.advanceTimersByTimeAsync(VALIDATE_WAIT_MS);
    expect(await late).toBe('busy');
    const checks = Array.from({ length: MAX_WAITING - 1 }, () => core.check(body()));
    await jest.advanceTimersByTimeAsync(RELEASE_LIMIT_MS - VALIDATE_WAIT_MS - 5_000);
    const first = core.validate(body());
    expect(await core.validate(body())).toBe('busy');
    expect(await core.check(body())).toEqual({ kind: 'unavailable' });
    await jest.advanceTimersByTimeAsync(5_000);
    await Promise.all([stuck, first, ...checks]);
    expect(order.slice(0, 2)).toEqual(['validate', 'check']);
    expect(order).toHaveLength(MAX_WAITING);
  });

  it('does not start a try that has no time for its submit', async () => {
    const { core } = setup();
    expect(await core.release(body(), Date.now() + 1_000, allow)).toEqual({ kind: 'busy' });
  });

  it('gives unavailable for a look that fails or hangs', async () => {
    expect(await setup().core.look(body())).toBe('present');
    const failed = setup({
      look: async () => {
        throw new WebAssembly.RuntimeError('unreachable');
      }
    });
    expect(await failed.core.look(body())).toBe('unavailable');
  });

  it('limits the new releases of all callers, also after a restart', async () => {
    let valid = false;
    const { core, start, used } = setup({
      validate: sdk => {
        used.push(sdk);
        return valid;
      }
    });
    for (let count = 0; count < MAX_NEW_RELEASES; count += 1) expect(await core.validate(body())).toBe('invalid');
    valid = true;
    const results = await Promise.all(Array.from({ length: MAX_NEW_RELEASES + 1 }, () => core.validate(body())));
    expect(results.filter(result => result === 'valid')).toHaveLength(MAX_NEW_RELEASES);
    expect(results.at(-1)).toBe('busy');
    const before = used.length;
    expect(await start().validate(body())).toBe('busy');
    expect(used).toHaveLength(before);
    jest.setSystemTime(Date.now() + QUOTA_WINDOW_MS);
    expect(await start().validate(body())).toBe('valid');
  });
});
