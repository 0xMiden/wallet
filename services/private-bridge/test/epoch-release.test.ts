/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { ALLOCATOR, body, epochBody, MIN_RECLAIM_BLOCKS, NONCE, RECLAIM_HEIGHT, START, WORD, World } from './harness';
import { canonicalBody } from '../src/parse';
import {
  BLOCK_MS,
  FINAL_ROW_TTL_MS,
  FUNDING_DEADLINE_MS,
  GIVE_UP_MS,
  HARD_LIMIT_MS,
  MAX_REJECTIONS,
  MISSING_LIMIT_MS,
  ORDER_DELAY_MS,
  ORDER_LIMIT_MS,
  ORDER_MARGIN_BLOCKS,
  ORDER_RETRY_MAX_MS,
  RETRY_BASE_MS,
  WATCHDOG_MS
} from '../src/state';
import type { CollateralResult, ReleaseResult } from '../src/types';

const HOUR = 3_600_000;
const SUBMIT = `submit ${WORD} ${NONCE}`;
const LOOK = `look ${WORD} ${NONCE}`;
const collateral = (blocksLeft = 2_000): CollateralResult => ({ kind: 'collateral', noteId: WORD, blocksLeft });
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
const turn = () => new Promise(resolve => setImmediate(resolve));

async function scheduled(changes: Parameters<typeof epochBody>[0] = {}): Promise<World> {
  const world = new World();
  await world.store(epochBody(changes));
  return world;
}

/** A release whose collateral note is on the network. */
async function ordering(blocksLeft?: number): Promise<World> {
  const world = await scheduled();
  world.releaser.answer(collateral(blocksLeft));
  await world.fire();
  world.epoch.calls.length = 0;
  return world;
}

describe('a Circle release', () => {
  it('keeps the text of its digest and its view, and never calls Epoch', async () => {
    const attachment = (felts: string) => `{"commitment":"${WORD}","felts":[${felts}]}`;
    expect(canonicalBody(body())).toBe(
      `{"note":"aa01","burn":"bb02","sponsorship":"cc03","attachments":[${attachment('"1","2","3","4"')},` +
        `${attachment('"5","6","7","8"')}],"releaseAt":${START}}`
    );
    const world = new World();
    await world.scheduled();
    expect(Object.keys(world.row ?? {})).not.toContain('route');
    expect(JSON.stringify(await world.controller.get())).toBe(`{"status":"scheduled","releaseAt":${START}}`);
    world.releaser.answer({ kind: 'spent' });
    world.releaser.checks.push({ kind: 'spent' });
    await world.fire();
    await world.fire();
    expect(JSON.stringify(await world.controller.get())).toBe(
      `{"status":"failed","releaseAt":${START},"failure":"note_spent"}`
    );
    expect(world.epoch.calls).toEqual([]);
    expect(world.releaser.terms).toBeUndefined();
  });
});

describe('PUT of an Epoch release', () => {
  it('checks the notes against the account of the Epoch allocator', async () => {
    const world = new World();
    expect(await world.controller.put(epochBody())).toEqual({
      created: true,
      view: { status: 'scheduled', releaseAt: START }
    });
    expect(world.releaser.allocatorId).toBe(ALLOCATOR);
    expect(world.epoch.calls).toEqual(['settings']);
    expect(await world.controller.put(epochBody())).toMatchObject({ created: false });
    expect(world.epoch.calls).toEqual(['settings']);
    await expect(world.controller.put(body())).rejects.toMatchObject({ code: 'conflict' });
  });

  it('stores nothing when Epoch is not available or the notes do not match', async () => {
    const world = new World();
    world.releaser.valid = 'invalid';
    await expect(world.controller.put(epochBody())).rejects.toMatchObject({ code: 'invalid_request' });
    world.epoch.current = null;
    await expect(world.controller.put(epochBody())).rejects.toMatchObject({ code: 'rate_limited' });
    expect(world.releaser.calls).toEqual(['validate']);
    expect([world.status, world.alarm]).toEqual(['none', null]);
  });
});

describe('before the try', () => {
  it('asks Epoch, then gives the Releaser the account and the last block', async () => {
    const world = await scheduled();
    world.releaser.submit(120, { kind: 'submitted', expirationBlock: 120 });
    await world.fire();
    expect(world.epoch.calls).toEqual(['settings', 'quote']);
    expect(world.releaser.calls).toEqual(['release', 'submit']);
    expect(world.releaser.terms).toEqual({
      allocatorId: ALLOCATOR,
      lastBlock: RECLAIM_HEIGHT - MIN_RECLAIM_BLOCKS - ORDER_MARGIN_BLOCKS
    });
    expect(world.status).toBe('releasing');
  });

  it('stays scheduled while Epoch does not offer the minimum, then fails with the money in the private note', async () => {
    const world = await scheduled();
    const waits: number[] = [];
    while (world.status === 'scheduled') {
      world.epoch.quotes.push('low');
      await world.fire();
      waits.push(world.wait / 1000);
    }
    expect(waits.slice(0, 8)).toEqual([15, 30, 60, 120, 240, 480, 900, 900]);
    expect(world.status).toBe('failed/no_quote');
    expect(world.now - START).toBeGreaterThanOrEqual(GIVE_UP_MS);
    expect(world.releaser.calls).toEqual([]);
    expect(world.stored).toBeNull();
  });

  it('fails with gave_up when Epoch does not answer', async () => {
    const world = await scheduled();
    world.epoch.quotes.push('unavailable');
    await world.fire();
    expect(world.wait).toBe(RETRY_BASE_MS);
    world.epoch.current = null;
    while (world.status === 'scheduled') await world.fire();
    expect(world.status).toBe('failed/gave_up');
    expect(world.epoch.calls.filter(call => call === 'quote')).toHaveLength(1);
    expect(world.releaser.calls).toEqual([]);
  });

  it('can be cancelled between two questions and during one', async () => {
    const between = await scheduled();
    between.epoch.quotes.push('low');
    await between.fire();
    expect(await between.controller.cancel()).toEqual({ status: 'cancelled', releaseAt: START });

    const during = await scheduled();
    during.epoch.quote = async () => {
      expect(during.status).toBe('scheduled');
      await during.controller.cancel();
      return 'good';
    };
    await during.fire();
    expect(during.status).toBe('cancelled');
    expect(during.releaser.calls).toEqual([]);
    expect(during.wait).toBe(FINAL_ROW_TTL_MS);
  });

  it('asks again when the object stops during the question, and the old handler starts no try', async () => {
    const world = await scheduled();
    const answers: ((result: 'good') => void)[] = [];
    world.epoch.quote = () => new Promise(resolve => answers.push(resolve));
    const old = world.fire();
    while (answers.length === 0) await turn();
    expect(world.wait).toBe(WATCHDOG_MS);
    world.restart();
    world.epoch.quote = async () => 'low';
    await world.fire();
    expect(world.status).toBe('scheduled');
    answers[0]?.('good');
    await old;
    expect(world.releaser.calls).toEqual([]);
    expect(world.status).toBe('scheduled');
  });

  it('does not count a note as missing while Epoch refuses the order', async () => {
    const world = await scheduled();
    world.releaser.answer({ kind: 'missing' });
    await world.fire();
    while (world.now - START < MISSING_LIMIT_MS) {
      world.epoch.quotes.push('low');
      await world.fire();
    }
    world.releaser.answer({ kind: 'missing' });
    await world.fire();
    expect(world.status).toBe('scheduled');
  });

  it('fails with order_expired when the reclaim height is too near', async () => {
    const world = await scheduled();
    world.releaser.answer({ kind: 'late' });
    await world.fire();
    expect(world.status).toBe('failed/order_expired');
    expect(world.stored).toBeNull();
  });

  it('keeps the funding deadline and the other reasons to stop', async () => {
    const late = await scheduled({ releaseAt: START + 10 * HOUR });
    expect(late.wait).toBe(FUNDING_DEADLINE_MS);
    late.releaser.looks.push('missing', 'missing');
    await late.fire();
    await late.fire();
    expect(late.status).toBe('failed/note_not_found');
    expect(late.epoch.calls).toEqual([]);

    const rejected = await scheduled();
    for (let count = 0; count < MAX_REJECTIONS; count += 1) {
      rejected.releaser.answer({ kind: 'rejected' });
      await rejected.fire();
    }
    expect(rejected.status).toBe('failed/transaction_rejected');
  });

  it('does not say gave_up when the money can be in the collateral note', async () => {
    const world = await scheduled();
    world.releaser.submit(120, new Error('reset'));
    await world.fire();
    while (world.status === 'releasing') await world.fire();
    expect(world.status).toBe('failed/result_unknown');
    expect(world.now - START).toBeGreaterThanOrEqual(HARD_LIMIT_MS);
  });
});

describe('the order', () => {
  it('starts after the commit of the collateral, and ends with released', async () => {
    const world = await scheduled();
    world.releaser.submit(120, { kind: 'submitted', expirationBlock: 120 });
    await world.fire();
    world.epoch.calls.length = 0;
    world.releaser.checks.push({ kind: 'pending', tip: 101 }, collateral());
    await world.fire();
    await world.fire();
    expect(world.wait).toBe(ORDER_DELAY_MS);
    expect(world.epoch.calls).toEqual([]);
    expect(world.stored).not.toBeNull();
    expect(await world.controller.get()).toEqual({ status: 'ordering', releaseAt: START });
    await expect(world.controller.cancel()).rejects.toMatchObject({ code: 'not_cancellable' });

    world.epoch.nonces.push(NONCE);
    world.epoch.submits.push('accepted');
    await world.fire();
    expect(world.epoch.calls).toEqual(['nonce', SUBMIT]);
    expect(await world.controller.get()).toEqual({ status: 'released', releaseAt: START, orderNonce: NONCE });
    expect(world.stored).toBeNull();
    expect(world.wait).toBe(FINAL_ROW_TTL_MS);
    await world.fire();
    expect(world.status).toBe('none');
  });

  it('has the nonce in the storage before the submit', async () => {
    const world = await ordering();
    world.epoch.nonces.push(NONCE);
    world.epoch.submit = async () => {
      expect(world.row).toMatchObject({ status: 'ordering', order: { nonce: NONCE } });
      return 'accepted';
    };
    await world.fire();
    expect(world.status).toBe('released');
  });

  it('looks before each new submit, and always uses the first nonce', async () => {
    const world = await ordering();
    world.epoch.nonces.push(NONCE, '78');
    world.epoch.submits.push('unknown', 'refused', 'unknown');
    world.epoch.sights.push('absent', 'unavailable', 'absent', 'present');
    for (let count = 0; count < 5; count += 1) {
      expect(world.status).toBe('ordering');
      await world.fire();
    }
    expect(world.status).toBe('released');
    expect(world.epoch.calls).toEqual(['nonce', SUBMIT, LOOK, SUBMIT, LOOK, LOOK, SUBMIT, LOOK]);
  });

  it('takes a new nonce only when Epoch has the order of another note with the old one', async () => {
    const world = await ordering();
    world.epoch.nonces.push(NONCE, '78');
    world.epoch.submits.push('unknown', 'unknown');
    world.epoch.sights.push('taken', 'present');
    await world.fire();
    expect(await world.controller.get()).toMatchObject({ status: 'ordering', orderNonce: NONCE });
    await world.fire();
    expect(await world.controller.get()).toMatchObject({ status: 'ordering', orderNonce: '78' });
    await world.fire();
    expect(await world.controller.get()).toEqual({ status: 'released', releaseAt: START, orderNonce: '78' });
    expect(world.epoch.calls).toEqual(['nonce', SUBMIT, LOOK, 'nonce', `submit ${WORD} 78`, `look ${WORD} 78`]);
  });

  it('does not submit a taken nonce that Epoch gives again', async () => {
    const world = await ordering();
    world.epoch.nonces.push(NONCE, NONCE, '78', NONCE, '79');
    world.epoch.submits.push('unknown', 'unknown', 'accepted');
    world.epoch.sights.push('taken', 'taken');
    const waits: number[] = [];
    for (let count = 0; count < 4; count += 1) {
      await world.fire();
      waits.push(world.wait / 1000);
    }
    expect(waits).toEqual([15, 30, 60, 120]);
    expect(await world.controller.get()).toEqual({ status: 'ordering', releaseAt: START });
    await world.fire();
    expect(world.status).toBe('released');
    expect(world.epoch.calls.filter(call => call.startsWith('submit'))).toEqual([
      SUBMIT,
      `submit ${WORD} 78`,
      `submit ${WORD} 79`
    ]);
  });

  it('takes one new nonce in each alarm, with a longer wait each time, and stops at the reclaim height', async () => {
    const world = await ordering();
    let last = 0;
    world.epoch.nonce = async () => String((last += 1));
    world.epoch.look = async () => 'taken';
    let alarms = 0;
    while (world.status === 'ordering') {
      await world.fire();
      alarms += 1;
    }
    expect(world.status).toBe('failed/refund_needed');
    expect(last).toBe(alarms);
    expect(alarms).toBeLessThan(30);
  });

  it('looks for the new nonce when the object stops between its store and the submit', async () => {
    const world = await ordering();
    world.epoch.nonces.push(NONCE, '78');
    world.epoch.submits.push('unknown');
    await world.fire();
    world.epoch.sights.push('taken', 'absent');
    const { submit } = world.epoch;
    world.epoch.submit = () => never();
    world.fire().catch(() => undefined);
    while (world.row?.order?.nonce !== '78') await turn();
    world.restart();
    world.epoch.submit = submit;
    world.epoch.submits.push('accepted');
    await world.fire();
    expect(world.status).toBe('released');
    expect(world.epoch.calls.slice(-2)).toEqual([`look ${WORD} 78`, `submit ${WORD} 78`]);
    expect(world.epoch.nonces).toEqual([]);
  });

  it('asks again for a nonce that Epoch did not give', async () => {
    const world = await ordering();
    world.epoch.nonces.push(null, NONCE);
    world.epoch.submits.push('accepted');
    await world.fire();
    expect(world.epoch.calls).toEqual(['nonce']);
    expect(world.wait).toBe(RETRY_BASE_MS);
    await world.fire();
    expect(world.status).toBe('released');
  });

  it('ignores an alarm that comes early or two times', async () => {
    const world = await ordering();
    await world.controller.alarm();
    expect(world.epoch.calls).toEqual([]);
    expect(world.wait).toBe(ORDER_DELAY_MS);
    world.epoch.nonces.push(NONCE);
    world.epoch.submits.push('unknown');
    await world.fire();
    await world.controller.alarm();
    await world.controller.alarm();
    expect(world.epoch.calls).toEqual(['nonce', SUBMIT]);
    expect(world.wait).toBe(RETRY_BASE_MS);
  });

  it('finds its order when the object stops during the submit', async () => {
    const world = await ordering();
    world.epoch.nonces.push(NONCE);
    world.epoch.submit = () => never();
    world.fire().catch(() => undefined);
    while (world.row?.order?.nonce !== NONCE) await turn();
    expect(world.wait).toBe(WATCHDOG_MS);
    world.restart();
    world.epoch.sights.push('present');
    await world.fire();
    expect(world.status).toBe('released');
    expect(world.epoch.calls).toEqual(['nonce', LOOK]);
  });

  it('never submits a nonce that is not the one in the storage', async () => {
    const world = await ordering();
    const answers: ((nonce: string) => void)[] = [];
    world.epoch.nonce = () => new Promise(resolve => answers.push(resolve));
    const old = world.fire();
    while (answers.length === 0) await turn();
    world.restart();
    world.epoch.nonce = async () => NONCE;
    world.epoch.submits.push('unknown');
    await world.fire();
    answers[0]?.('78');
    await old;
    expect(world.row).toMatchObject({ status: 'ordering', order: { nonce: NONCE } });
    expect(world.epoch.calls).toEqual([SUBMIT]);
  });

  it('continues after an error and while no key opens the body', async () => {
    const world = await ordering();
    const { keys } = world;
    world.keys = { current: undefined, previous: undefined };
    await world.fire();
    expect(world.epoch.calls).toEqual([]);
    world.keys = keys;
    world.epoch.nonces.push(NONCE);
    world.epoch.submits.push(new Error('reset'));
    await world.fire();
    expect(world.status).toBe('ordering');
    world.epoch.sights.push('present');
    await world.fire();
    expect(world.status).toBe('released');
  });

  it('fails with refund_needed at the reclaim height, and shows the nonce', async () => {
    const blocksLeft = 2_000;
    const world = await ordering(blocksLeft);
    const start = world.now;
    world.epoch.nonces.push(NONCE);
    const waits: number[] = [];
    while (world.status === 'ordering') {
      world.epoch.submits.push('refused');
      world.epoch.sights.push('absent');
      await world.fire();
      waits.push(world.wait);
    }
    expect(waits.slice(0, 6)).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, ORDER_RETRY_MAX_MS]);
    expect(world.now - start).toBe(blocksLeft * BLOCK_MS);
    expect(await world.controller.get()).toEqual({
      status: 'failed',
      releaseAt: START,
      failure: 'refund_needed',
      orderNonce: NONCE
    });
    expect(world.stored).toBeNull();
    expect(world.wait).toBe(FINAL_ROW_TTL_MS);
  });

  it('has one try after the reclaim height, and a limit for a reclaim height that is far away', async () => {
    const past = await ordering(-5);
    past.epoch.nonces.push(NONCE);
    past.epoch.submits.push('refused');
    await past.fire();
    expect(past.epoch.calls).toEqual(['nonce', SUBMIT]);
    expect(past.status).toBe('failed/refund_needed');

    const far = await ordering(10_000_000);
    const start = far.now;
    while (far.status === 'ordering') await far.fire();
    expect(far.status).toBe('failed/refund_needed');
    expect(far.now - start).toBe(ORDER_LIMIT_MS);
  });

  it('starts for a release that another runner made', async () => {
    const results: ReleaseResult[] = [{ kind: 'spent' }];
    const world = await scheduled();
    world.releaser.answer(...results);
    world.releaser.checks.push(collateral());
    await world.fire();
    await world.fire();
    expect(world.status).toBe('ordering');
  });
});
