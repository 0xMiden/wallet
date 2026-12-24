/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { body, ID, KEY_A, KEY_B, START, World } from './harness';
import { openBody, sealBody } from '../src/payload-crypto';
import {
  CHECK_INTERVAL_MS,
  CHECK_RETRY_MS,
  EXPIRY_MARGIN_BLOCKS,
  FINAL_ROW_TTL_MS,
  FUNDING_DEADLINE_MS,
  GIVE_UP_MS,
  HARD_LIMIT_MS,
  MAX_LOOKS,
  MAX_REJECTIONS,
  MISSING_LIMIT_MS,
  RETRY_BASE_MS,
  SPENT_CONFIRM_MS,
  WATCHDOG_MS
} from '../src/state';
import type { CheckResult, NoteSight } from '../src/types';

const HOUR = 3_600_000;
const MINUTE = 60_000;
const pending = (tip: number): CheckResult => ({ kind: 'pending', tip });

describe('PUT', () => {
  it('validates, encrypts and schedules', async () => {
    const world = new World();
    const outcome = await world.controller.put(body({ releaseAt: START + HOUR }));
    expect(outcome).toEqual({ created: true, view: { status: 'scheduled', releaseAt: START + HOUR } });
    expect(world.alarm).toBe(START + HOUR);
    expect(Buffer.from(world.stored ?? []).toString('latin1')).not.toContain('aa01');
  });

  it('releases a time in the past now, and shows the time of the request body', async () => {
    const world = new World();
    await world.scheduled({ releaseAt: START - HOUR });
    expect(world.alarm).toBe(START);
    expect(await world.controller.get()).toEqual({ status: 'scheduled', releaseAt: START - HOUR });
  });

  it('gives the current state for the same body and a conflict for a different body', async () => {
    const world = new World();
    await world.scheduled();
    expect(await world.controller.put(body())).toEqual({
      created: false,
      view: { status: 'scheduled', releaseAt: START }
    });
    await expect(world.controller.put(body({ burn: 'bb03' }))).rejects.toMatchObject({ code: 'conflict' });
    expect(world.releaser.calls).toEqual([]);
    await world.controller.cancel();
    expect(await world.controller.put(body())).toMatchObject({ created: false, view: { status: 'cancelled' } });
  });

  it('stores nothing for notes that do not match or a busy Releaser', async () => {
    const world = new World();
    world.releaser.valid = 'invalid';
    await expect(world.controller.put(body())).rejects.toMatchObject({ code: 'invalid_request' });
    world.releaser.valid = 'busy';
    await expect(world.controller.put(body())).rejects.toMatchObject({ code: 'rate_limited' });
    expect(world.status).toBe('none');
    expect(world.alarm).toBeNull();
  });

  it('keeps one row when two requests validate at the same time', async () => {
    const world = new World();
    const outcomes = await Promise.all([world.controller.put(body()), world.controller.put(body())]);
    expect(outcomes.map(({ created }) => created).sort()).toEqual([false, true]);
    const other = new World();
    const mixed = await Promise.allSettled([
      other.controller.put(body()),
      other.controller.put(body({ note: 'aa02' }))
    ]);
    expect(mixed.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  });
});

describe('release', () => {
  it('submits, waits for the commit, deletes the body, and deletes the row after 24 hours', async () => {
    const world = new World();
    await world.scheduled({ releaseAt: START + HOUR });
    world.releaser.submit(120, { kind: 'submitted', expirationBlock: 120 });
    await world.fire();
    expect(world.now).toBe(START + HOUR);
    expect(world.status).toBe('releasing');
    expect(world.wait).toBe(CHECK_INTERVAL_MS);
    world.releaser.checks.push(pending(101), { kind: 'released' });
    await world.fire();
    expect(world.status).toBe('releasing');
    await world.fire();
    expect(world.status).toBe('released');
    expect(world.stored).toBeNull();
    expect(world.wait).toBe(FINAL_ROW_TTL_MS);
    await world.fire();
    expect(world.status).toBe('none');
    expect(world.alarm).toBeNull();
    await expect(world.controller.get()).rejects.toMatchObject({ code: 'not_found' });
    expect(world.releaser.calls).toEqual(['release', 'submit', 'check', 'check']);
  });

  it('has the block in the storage before the submit', async () => {
    const world = new World();
    await world.scheduled();
    world.releaser.tries.push(async permit => {
      expect(world.row).toMatchObject({ status: 'releasing', attempt: 1, expirationBlock: null });
      expect(await permit(120)).toBe(true);
      expect(world.row).toMatchObject({ status: 'releasing', expirationBlock: 120 });
      return { kind: 'submitted', expirationBlock: 120 };
    });
    await world.fire();
  });

  it('ignores an alarm that comes early or two times', async () => {
    const world = new World();
    await world.scheduled({ releaseAt: START + HOUR });
    await world.controller.alarm();
    expect(world.releaser.calls).toEqual([]);
    expect(world.alarm).toBe(START + HOUR);
    world.releaser.submit(120, { kind: 'submitted', expirationBlock: 120 });
    await world.fire();
    world.releaser.checks.push(pending(101), { kind: 'released' });
    await world.controller.alarm();
    await world.controller.alarm();
    await world.controller.alarm();
    expect(world.releaser.calls).toEqual(['release', 'submit', 'check', 'check']);
    expect(world.status).toBe('released');
    expect(world.wait).toBe(FINAL_ROW_TTL_MS);
  });

  it('tries again with a longer wait each time when the prover or the RPC is down, then gives up', async () => {
    const world = new World();
    await world.scheduled();
    const waits: number[] = [];
    while (world.status === 'none' || world.status === 'scheduled') {
      world.releaser.answer({ kind: 'unavailable' });
      await world.fire();
      waits.push(world.wait / 1000);
    }
    expect(waits.slice(0, 9)).toEqual([15, 30, 60, 120, 240, 480, 900, 900, 900]);
    expect(world.status).toBe('failed/gave_up');
    expect(world.now - START).toBeGreaterThanOrEqual(GIVE_UP_MS);
    expect(world.now - START).toBeLessThan(GIVE_UP_MS + 900_000);
    expect(world.stored).toBeNull();
  });

  it('can be cancelled between two tries, and a busy Releaser is not a failure', async () => {
    const world = new World();
    await world.scheduled();
    world.releaser.answer({ kind: 'busy' });
    await world.fire();
    expect(world.status).toBe('scheduled');
    expect(world.wait).toBe(RETRY_BASE_MS);
    expect(await world.controller.cancel()).toEqual({ status: 'cancelled', releaseAt: START });
  });
});

describe('the funding deadline', () => {
  const releaseAt = START + 10 * HOUR;

  async function late(...looks: (NoteSight | Error)[]): Promise<World> {
    const world = new World();
    await world.scheduled({ releaseAt });
    world.releaser.looks.push(...looks);
    return world;
  }

  it('looks one time for the note, then waits for the release time', async () => {
    const world = await late('present');
    expect(world.wait).toBe(FUNDING_DEADLINE_MS);
    await world.fire();
    expect(world.status).toBe('scheduled');
    expect(world.alarm).toBe(releaseAt);
    world.releaser.answer({ kind: 'released' });
    await world.fire();
    expect(world.releaser.calls).toEqual(['look', 'release']);
    expect(world.status).toBe('released');
  });

  it('fails with note_not_found after two looks that miss the note, and deletes the body', async () => {
    const world = await late('missing', 'missing');
    await world.fire();
    expect(world.status).toBe('scheduled');
    expect(world.wait).toBe(5 * MINUTE);
    await world.fire();
    expect(world.status).toBe('failed/note_not_found');
    expect(world.now).toBe(START + 65 * MINUTE);
    expect(world.stored).toBeNull();
    expect(world.wait).toBe(FINAL_ROW_TTL_MS);
    expect(world.releaser.calls).toEqual(['look', 'look']);
  });

  it('keeps a note that only the second look finds', async () => {
    const world = await late('missing', 'present');
    await world.fire();
    await world.fire();
    expect(world.status).toBe('scheduled');
    expect(world.alarm).toBe(releaseAt);
  });

  it('stops after a few looks with no answer, and the release time decides', async () => {
    const world = await late('unavailable', new Error('reset'), 'missing', 'unavailable');
    while (world.now < releaseAt - HOUR && world.alarm !== releaseAt) await world.fire();
    expect(world.releaser.calls).toHaveLength(MAX_LOOKS);
    expect(world.status).toBe('scheduled');
    expect(world.alarm).toBe(releaseAt);
  });

  it('does not count a look again when the object stops during it', async () => {
    const world = await late();
    world.releaser.look = () => new Promise<never>(() => undefined);
    world.fire().catch(() => undefined);
    while (world.row?.looks !== 1) await new Promise(resolve => setImmediate(resolve));
    expect(world.wait).toBe(5 * MINUTE);
    world.restart();
    expect(await world.controller.cancel()).toMatchObject({ status: 'cancelled' });
  });

  it('does not change a release that the user cancelled during the look', async () => {
    const world = await late();
    world.releaser.look = async () => {
      await world.controller.cancel();
      return 'present';
    };
    await world.fire();
    expect(world.status).toBe('cancelled');
    expect(world.wait).toBe(FINAL_ROW_TTL_MS);
  });

  it('has no look for a release that is due before the deadline, and none after the release time', async () => {
    const early = new World();
    await early.scheduled({ releaseAt: START + FUNDING_DEADLINE_MS });
    expect(early.wait).toBe(FUNDING_DEADLINE_MS);
    early.releaser.answer({ kind: 'missing' });
    await early.fire();
    expect(early.releaser.calls).toEqual(['release']);

    const between = new World();
    await between.scheduled({ releaseAt: START + FUNDING_DEADLINE_MS + MINUTE });
    between.releaser.looks.push('missing');
    between.releaser.answer({ kind: 'missing' });
    await between.fire();
    expect(between.wait).toBe(MINUTE);
    await between.fire();
    expect(between.releaser.calls).toEqual(['look', 'release']);
    expect(between.status).toBe('scheduled');
  });
});

describe('a submit with an unknown result', () => {
  it('is released when the check finds our burn note', async () => {
    const world = new World();
    await world.scheduled();
    world.releaser.submit(120, new Error('The Releaser was reset'));
    await world.fire();
    expect(world.status).toBe('releasing');
    world.releaser.checks.push({ kind: 'released' });
    await world.fire();
    expect(world.status).toBe('released');
    expect(world.releaser.calls).toEqual(['release', 'submit', 'check']);
  });

  it('only checks until the network is past the expiration block, then tries from the start', async () => {
    const world = new World();
    await world.scheduled();
    world.releaser.submit(120, { kind: 'unknown', expirationBlock: 120, refused: false });
    await world.fire();
    const last = 120 + EXPIRY_MARGIN_BLOCKS;
    world.releaser.checks.push(
      pending(105),
      { kind: 'unavailable' },
      new Error('reset'),
      pending(last),
      pending(last + 1)
    );
    for (let count = 0; count < 4; count += 1) {
      await world.fire();
      expect(world.status).toBe('releasing');
      await expect(world.controller.cancel()).rejects.toMatchObject({ code: 'not_cancellable' });
    }
    await world.fire();
    expect(world.status).toBe('scheduled');
    world.releaser.submit(200, { kind: 'submitted', expirationBlock: 200 });
    await world.fire();
    world.releaser.checks.push({ kind: 'released' });
    await world.fire();
    expect(world.status).toBe('released');
    expect(world.releaser.calls.filter(call => call === 'submit')).toHaveLength(2);
  });

  it('does not say gave_up while the network gives no answer, until the absolute end', async () => {
    const world = new World();
    await world.scheduled();
    world.releaser.submit(120, new Error('reset'));
    await world.fire();
    while (world.status === 'releasing') await world.fire();
    expect(world.status).toBe('failed/gave_up');
    expect(world.now - START).toBeGreaterThanOrEqual(HARD_LIMIT_MS);
  });
});

describe('an object that stops during a try', () => {
  it('continues with a check when the try had the permission to submit', async () => {
    const world = new World();
    await world.scheduled();
    world.releaser.tries.push(async permit => {
      await permit(120);
      return new Promise<never>(() => undefined);
    });
    const lost = world.fire();
    while (world.row?.expirationBlock !== 120) await new Promise(resolve => setImmediate(resolve));
    expect(world.wait).toBe(CHECK_RETRY_MS);
    world.restart();
    world.releaser.checks.push(pending(123));
    await world.fire();
    expect(world.releaser.calls).toEqual(['release', 'check']);
    expect(world.status).toBe('scheduled');
    expect(lost).toBeInstanceOf(Promise);
  });

  it('goes back to scheduled when the try did not ask for the permission', async () => {
    const world = new World();
    await world.scheduled();
    world.releaser.tries.push(() => new Promise<never>(() => undefined));
    world.fire().catch(() => undefined);
    while (!world.releaser.calls.includes('release')) await new Promise(resolve => setImmediate(resolve));
    expect(world.wait).toBe(WATCHDOG_MS);
    world.restart();
    world.releaser.checks.push(new Error('The network is down'));
    await world.fire();
    expect(world.status).toBe('scheduled');
  });

  it('takes the permission from the old try, so it cannot submit after a cancel or during a new try', async () => {
    const world = new World();
    await world.scheduled();
    const permits: ((block: number) => Promise<boolean>)[] = [];
    world.releaser.tries.push(async permit => {
      permits.push(permit);
      throw new Error('The connection to the Releaser is lost');
    });
    await world.fire();
    expect(world.status).toBe('scheduled');
    const [old] = permits;
    expect(await old?.(120)).toBe(false);
    world.releaser.tries.push(async () => {
      expect(await old?.(120)).toBe(false);
      return { kind: 'unavailable' };
    });
    await world.fire();
    await world.controller.cancel();
    expect(await old?.(120)).toBe(false);
    expect(world.row).toMatchObject({ status: 'cancelled', expirationBlock: null });
  });
});

describe('the reasons to stop', () => {
  it('fails with note_spent only after two checks, and prefers our burn note', async () => {
    const world = new World();
    await world.scheduled();
    world.releaser.answer({ kind: 'spent' });
    await world.fire();
    expect(world.status).toBe('releasing');
    expect(world.wait).toBe(SPENT_CONFIRM_MS);
    world.releaser.checks.push({ kind: 'spent' });
    await world.fire();
    expect(world.status).toBe('failed/note_spent');
    expect(world.stored).toBeNull();

    const late = new World();
    await late.scheduled();
    late.releaser.answer({ kind: 'spent' });
    late.releaser.checks.push({ kind: 'released' });
    await late.fire();
    await late.fire();
    expect(late.status).toBe('released');
  });

  it('fails with note_spent when the user takes the note back after our submit', async () => {
    const world = new World();
    await world.scheduled();
    world.releaser.submit(120, { kind: 'submitted', expirationBlock: 120 });
    world.releaser.checks.push({ kind: 'spent' }, { kind: 'unavailable' }, { kind: 'spent' });
    for (let count = 0; count < 4; count += 1) await world.fire();
    expect(world.status).toBe('failed/note_spent');
  });

  it('waits for a note that is not on the network, then releases it', async () => {
    const world = new World();
    await world.scheduled();
    world.releaser.answer({ kind: 'missing' }, { kind: 'missing' }, { kind: 'missing' });
    const waits: number[] = [];
    for (let count = 0; count < 3; count += 1) {
      await world.fire();
      waits.push(world.wait / 1000);
    }
    expect(waits).toEqual([5, 10, 20]);
    world.releaser.submit(120, { kind: 'submitted', expirationBlock: 120 });
    world.releaser.checks.push({ kind: 'released' });
    await world.fire();
    await world.fire();
    expect(world.status).toBe('released');
  });

  it('fails with note_not_found after 30 minutes', async () => {
    const world = new World();
    await world.scheduled();
    while (world.status === 'scheduled') {
      world.releaser.answer({ kind: 'missing' });
      await world.fire();
    }
    expect(world.status).toBe('failed/note_not_found');
    expect(world.now - START).toBeGreaterThanOrEqual(MISSING_LIMIT_MS);
    expect(world.now - START).toBeLessThan(MISSING_LIMIT_MS + 60_000);
  });

  it('does not fail with note_not_found at the first answer after an RPC outage', async () => {
    const world = new World();
    await world.scheduled();
    while (world.now - START < MISSING_LIMIT_MS) {
      world.releaser.answer({ kind: 'unavailable' });
      await world.fire();
    }
    world.releaser.answer({ kind: 'missing' });
    await world.fire();
    expect(world.status).toBe('scheduled');
  });

  it('fails with transaction_rejected after 8 failed executions', async () => {
    const world = new World();
    await world.scheduled();
    for (let count = 1; count <= MAX_REJECTIONS; count += 1) {
      expect(world.status).toBe('scheduled');
      world.releaser.answer({ kind: 'rejected' });
      await world.fire();
    }
    expect(world.status).toBe('failed/transaction_rejected');
  });

  it('counts a refused submit only after the expiration block', async () => {
    const world = new World();
    await world.scheduled();
    for (let count = 1; count <= MAX_REJECTIONS; count += 1) {
      world.releaser.submit(120, { kind: 'unknown', expirationBlock: 120, refused: true });
      world.releaser.checks.push(pending(123));
      await world.fire();
      expect(world.row?.rejections).toBe(count - 1);
      await world.fire();
      expect(world.row?.rejections).toBe(count);
    }
    expect(world.status).toBe('failed/transaction_rejected');
  });

  it('recovers when the first release of the account loses the deployment race', async () => {
    // The node refuses the start from nonce 0, because another transaction deployed the account after the import. The
    // Releaser reports that as not refused (see notes.node.mjs). It is no rejection, and the next try imports.
    const world = new World();
    await world.scheduled();
    for (let count = 0; count < MAX_REJECTIONS + 1; count += 1) {
      world.releaser.submit(120, { kind: 'unknown', expirationBlock: 120, refused: false });
      world.releaser.checks.push(pending(123));
      await world.fire();
      await world.fire();
      expect(world.row).toMatchObject({ status: 'scheduled', rejections: 0 });
    }
    world.releaser.submit(200, { kind: 'submitted', expirationBlock: 200 });
    world.releaser.checks.push({ kind: 'released' });
    await world.fire();
    await world.fire();
    expect(world.status).toBe('released');
  });
});

describe('DELETE and the alarm', () => {
  it('has one result: the cancel is first', async () => {
    const world = new World();
    await world.scheduled();
    const cancelled = world.controller.cancel();
    await world.controller.alarm();
    await expect(cancelled).resolves.toMatchObject({ status: 'cancelled' });
    expect(world.releaser.calls).toEqual([]);
    expect(world.stored).toBeNull();
    await expect(world.controller.cancel()).rejects.toMatchObject({ code: 'not_cancellable' });
  });

  it('has one result: the alarm is first', async () => {
    const world = new World();
    await world.scheduled();
    world.releaser.submit(120, { kind: 'submitted', expirationBlock: 120 });
    const alarm = world.controller.alarm();
    await expect(world.controller.cancel()).rejects.toMatchObject({ code: 'not_cancellable' });
    await alarm;
    expect(world.releaser.calls).toEqual(['release', 'submit']);
    expect(world.status).toBe('releasing');
  });
});

describe('storage and keys', () => {
  it('sets a lost alarm again on GET', async () => {
    const world = new World();
    await world.scheduled();
    world.alarm = null;
    await world.controller.get();
    expect(world.alarm).toBe(START);
  });

  it('sets a later alarm after an error, and throws only when that fails too', async () => {
    const world = new World();
    await world.scheduled();
    world.alarmError = new Error('storage');
    await expect(world.controller.alarm()).rejects.toThrow('storage');
    // The status is `releasing` with no try. The next alarm checks, then goes back to `scheduled`.
    world.alarmError = null;
    world.releaser.checks.push(pending(100));
    await world.controller.alarm();
    expect(world.status).toBe('scheduled');
  });

  it('opens a body with the previous key after a rotation, and waits when no key opens it', async () => {
    const world = new World();
    await world.scheduled();
    world.keys = { current: KEY_B, previous: undefined };
    await world.fire();
    expect(world.releaser.calls).toEqual([]);
    expect(world.status).toBe('scheduled');
    world.keys = { current: KEY_B, previous: KEY_A };
    world.releaser.answer({ kind: 'released' });
    await world.fire();
    expect(world.status).toBe('released');
  });

  it('binds the ciphertext to the release ID and uses a new IV each time', async () => {
    const keys = { current: KEY_A, previous: undefined };
    const text = JSON.stringify(body({ releaseAt: 5 }));
    const [first, second] = await Promise.all([sealBody(text, ID, keys), sealBody(text, ID, keys)]);
    expect(first).not.toEqual(second);
    await expect(openBody(first, ID, keys)).resolves.toEqual(body({ releaseAt: 5 }));
    await expect(openBody(first, 'cd'.repeat(32), keys)).rejects.toThrow('payload_unreadable');
    const changed = first.slice();
    changed[20] = (changed[20] ?? 0) ^ 1;
    await expect(openBody(changed, ID, keys)).rejects.toThrow('payload_unreadable');
    await expect(sealBody(text, ID, { current: 'short', previous: undefined })).rejects.toThrow('payload_key_invalid');
  });
});
