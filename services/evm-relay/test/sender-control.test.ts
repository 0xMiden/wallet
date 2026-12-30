/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { privateKeyToAccount } from 'viem/accounts';

import { TEST_EXECUTOR } from './harness';
import { memoryDatabase, type MemoryDatabase } from './sqlite';
import type { Hex } from '../src/config';
import { ChainPausedError, RelaySender, type ChainControl, type SenderDeps, type SubmitJob } from '../src/sender';

const RELAYER = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const OPERATOR = 'operator@miden.team';
const OTHER_OPERATOR = 'other@miden.team';
const START = 1_700_000_000_000;
const TARGET_A: Hex = `0x${'2a'.repeat(20)}`;
const TARGET_B: Hex = `0x${'2b'.repeat(20)}`;
const DEFAULTS: ChainControl = { paused: false, pausedChange: null, targets: null, targetsChange: null };

function job(overrides: Partial<SubmitJob> = {}): SubmitJob {
  return {
    id: `0x${'01'.repeat(32)}`,
    chainId: 8453,
    evmAddress: `0x${'0a'.repeat(20)}`,
    data: '0xdeadbeef',
    gas: 240_000n,
    maxFeePerGas: 2_100_000_000n,
    maxPriorityFeePerGas: 100_000_000n,
    authorization: null,
    deadline: 1_900_000_000,
    chainNonce: 5,
    sponsoredRecovery: false,
    ...overrides
  };
}

/** An operator job: it has a note. */
function operatorJob(): SubmitJob {
  return job({
    id: `0x${'0f'.repeat(32)}`,
    evmAddress: `0x${'0e'.repeat(20)}`,
    note: { kind: 'approve', operator: OPERATOR, detail: { token: TARGET_A, amountIn: '5000000', minAmountOut: null } }
  });
}

interface Setup {
  db: MemoryDatabase;
  sender: RelaySender;
  clock: { now: number };
  /** The number of signatures. */
  signs: () => number;
  deps: (db: MemoryDatabase) => SenderDeps;
}

function setup(signDelayMs = 0): Setup {
  const db = memoryDatabase();
  const clock = { now: START };
  let signs = 0;
  const deps = (database: MemoryDatabase): SenderDeps => ({
    sql: database,
    relayer: () => TEST_EXECUTOR,
    sign: async transaction => {
      signs += 1;
      if (signDelayMs > 0) await new Promise(resolve => setTimeout(resolve, signDelayMs));
      return RELAYER.signTransaction(transaction);
    },
    broadcast: async () => 'accepted',
    receipts: async (_chainId, hashes) => hashes.map(() => null),
    fees: async () => ({ baseFee: 1n, priorityFee: 1n }),
    simulate: async (_chainId, calls) => calls.map(() => 'succeeds'),
    alarmAt: async () => null,
    schedule: async () => undefined,
    now: () => clock.now
  });
  return { db, sender: new RelaySender(deps(db)), clock, signs: () => signs, deps };
}

function rows(db: MemoryDatabase): Record<string, unknown>[] {
  return db.run('SELECT id, nonce FROM inflight ORDER BY nonce');
}

describe('the controls of a Sender', () => {
  it('starts not paused and with no target list', () => {
    expect(setup().sender.control()).toEqual(DEFAULTS);
  });

  it('pauses and resumes the chain, and records the operator and the time of each change', async () => {
    const { sender, clock } = setup();
    clock.now = START + 1000;
    await expect(sender.setPaused(true, OPERATOR)).resolves.toEqual({
      ...DEFAULTS,
      paused: true,
      pausedChange: { operator: OPERATOR, at: START + 1000 }
    });
    clock.now = START + 2000;
    await expect(sender.setPaused(false, OTHER_OPERATOR)).resolves.toEqual({
      ...DEFAULTS,
      pausedChange: { operator: OTHER_OPERATOR, at: START + 2000 }
    });
    // The same value again is a change too.
    clock.now = START + 3000;
    await expect(sender.setPaused(false, OPERATOR)).resolves.toMatchObject({
      paused: false,
      pausedChange: { operator: OPERATOR, at: START + 3000 }
    });
    expect(sender.control().targetsChange).toBeNull();
  });

  it('sets a target list in its order, and removes it so RELAY_CONFIG applies again', async () => {
    const { sender, clock } = setup();
    const list = [
      { address: TARGET_B, label: 'Bridge' },
      { address: TARGET_A, label: null }
    ];
    clock.now = START + 5000;
    await expect(sender.setTargets(list, OPERATOR)).resolves.toEqual({
      ...DEFAULTS,
      targets: list,
      targetsChange: { operator: OPERATOR, at: START + 5000 }
    });
    clock.now = START + 6000;
    await expect(sender.setTargets(null, OTHER_OPERATOR)).resolves.toEqual({
      ...DEFAULTS,
      targetsChange: { operator: OTHER_OPERATOR, at: START + 6000 }
    });
    expect(sender.control().pausedChange).toBeNull();
  });

  it('stores only the known fields of an entry', async () => {
    const { sender, db } = setup();
    const entry = Object.assign({ address: TARGET_A, label: 'A' }, { extra: 'not stored' });
    await sender.setTargets([entry], OPERATOR);
    expect(db.run("SELECT value FROM meta WHERE key = 'targets'")).toEqual([
      { value: JSON.stringify([{ address: TARGET_A, label: 'A' }]) }
    ]);
  });

  it('keeps the controls for a new Sender on the same storage', async () => {
    const first = setup();
    await first.sender.setPaused(true, OPERATOR);
    await first.sender.setTargets([{ address: TARGET_A, label: 'A' }], OPERATOR);
    const again = new RelaySender(first.deps(first.db));
    expect(again.control()).toEqual(first.sender.control());
    expect(again.control()).toMatchObject({ paused: true, targets: [{ address: TARGET_A, label: 'A' }] });
  });

  it('reads the defaults from a store of an earlier deploy, which has no control key', async () => {
    const { deps } = setup();
    const db = memoryDatabase();
    db.run('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.run(
      "INSERT INTO meta (key, value) VALUES ('next_nonce', '9'), ('chain_id', '8453'), ('relayer', ?)",
      TEST_EXECUTOR
    );
    const sender = new RelaySender(deps(db));
    expect(sender.control()).toEqual(DEFAULTS);
    await sender.submit(job());
    expect(rows(db)).toEqual([{ id: job().id, nonce: 9 }]);
  });

  it('refuses a stored value that is not valid', () => {
    const { sender, db } = setup();
    db.run("INSERT INTO meta (key, value) VALUES ('paused', 'yes')");
    expect(() => sender.control()).toThrow('The stored relay has a bad value.');
  });
});

describe('submit on a paused chain', () => {
  it('refuses a new relay before it signs or stores anything', async () => {
    const { sender, db, signs } = setup();
    await sender.setPaused(true, OPERATOR);
    const before = db.run("SELECT key, value FROM meta WHERE key = 'next_nonce'");

    await expect(sender.submit(job())).rejects.toBeInstanceOf(ChainPausedError);

    expect(signs()).toBe(0);
    expect(rows(db)).toEqual([]);
    expect(db.run("SELECT key, value FROM meta WHERE key = 'next_nonce'")).toEqual(before);
  });

  it('still runs an operator job, so a rebalance is not blocked', async () => {
    const { sender, db } = setup();
    await sender.setPaused(true, OPERATOR);
    await expect(sender.submit(operatorJob())).resolves.toMatchObject({ status: 'job', job: { state: 'pending' } });
    expect(rows(db)).toHaveLength(1);
  });

  it('still returns a stored relay when the same relay comes again', async () => {
    const { sender } = setup();
    const stored = await sender.submit(job());
    await sender.setPaused(true, OPERATOR);
    await expect(sender.submit(job())).resolves.toEqual(stored);
  });

  it('takes a new relay again after a resume', async () => {
    const { sender } = setup();
    await sender.setPaused(true, OPERATOR);
    await expect(sender.submit(job())).rejects.toBeInstanceOf(ChainPausedError);
    await sender.setPaused(false, OPERATOR);
    await expect(sender.submit(job())).resolves.toMatchObject({ status: 'job' });
  });

  it('lets a pause wait for a submit that is in the exclusive section', async () => {
    const { sender, db } = setup(20);
    const first = sender.submit(job());
    const pause = sender.setPaused(true, OPERATOR);
    await expect(first).resolves.toMatchObject({ status: 'job' });
    await expect(pause).resolves.toMatchObject({ paused: true });
    expect(rows(db)).toHaveLength(1);
    const second = job({ id: `0x${'02'.repeat(32)}`, evmAddress: `0x${'0b'.repeat(20)}` });
    await expect(sender.submit(second)).rejects.toBeInstanceOf(ChainPausedError);
  });

  it('does not stop the timer of a pending relay', async () => {
    const { sender } = setup();
    await sender.submit(job());
    await sender.setPaused(true, OPERATOR);
    await expect(sender.tick()).resolves.toBeUndefined();
    expect(sender.get(job().id)).toMatchObject({ state: 'pending' });
  });
});
