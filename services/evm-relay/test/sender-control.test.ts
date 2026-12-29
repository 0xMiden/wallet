/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { privateKeyToAccount } from 'viem/accounts';

import { TARGET, TEST_EXECUTOR } from './harness';
import { OPERATOR, SUBMIT_JOB as JOB } from './relay-fakes';
import { memoryDatabase, type MemoryDatabase } from './sqlite';
import { ChainPausedError, RelaySender, type ChainControl, type RelayTransaction, type SubmitJob } from '../src/sender';

const RELAYER = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const OTHER_OPERATOR = 'other@miden.team';
const START = 1_700_000_000_000;
const DEFAULTS: ChainControl = { paused: false, pausedChange: null, targets: null, targetsChange: null };

/** A relay of another address. */
const SECOND_JOB: SubmitJob = { ...JOB, id: `0x${'02'.repeat(32)}`, evmAddress: `0x${'0b'.repeat(20)}` };

/** A Sender over `db`. `signDelayMs` makes the signer yield, as the real one can. */
function setup(db: MemoryDatabase = memoryDatabase(), signDelayMs = 0) {
  const clock = { now: START };
  const signed: RelayTransaction[] = [];
  /** The time of each alarm that the Sender armed. */
  const alarms: number[] = [];
  const sender = new RelaySender({
    sql: db,
    relayer: () => TEST_EXECUTOR,
    sign: async transaction => {
      signed.push(transaction);
      if (signDelayMs > 0) await new Promise(resolve => setTimeout(resolve, signDelayMs));
      return RELAYER.signTransaction(transaction);
    },
    broadcast: async () => 'accepted',
    receipts: async (_chainId, hashes) => hashes.map(() => null),
    fees: async () => ({ baseFee: 1n, priorityFee: 1n }),
    simulate: async (_chainId, calls) => calls.map(() => 'succeeds'),
    alarmAt: async () => null,
    schedule: async atMs => {
      alarms.push(atMs);
    },
    now: () => clock.now
  });
  /** The id and the nonce of each stored relay. */
  const rows = () => db.run('SELECT id, nonce FROM inflight ORDER BY nonce');
  return { db, sender, clock, signed, alarms, rows };
}

describe('the controls of a Sender', () => {
  it('pauses and resumes the chain, and records the operator and the time of each change', async () => {
    const { sender, clock } = setup();
    const paused = { ...DEFAULTS, paused: true, pausedChange: { operator: OPERATOR, at: START } };
    await expect(sender.pausedWrite(true, OPERATOR)).resolves.toEqual({ before: DEFAULTS, after: paused });
    clock.now += 1000;
    const resumed = { ...DEFAULTS, pausedChange: { operator: OTHER_OPERATOR, at: START + 1000 } };
    await expect(sender.pausedWrite(false, OTHER_OPERATOR)).resolves.toEqual({ before: paused, after: resumed });
    expect(sender.control()).toEqual(resumed);
  });

  it('keeps the controls for a new Sender on the same storage', async () => {
    const { db, sender } = setup();
    await sender.pausedWrite(true, OPERATOR);
    await sender.targetsWrite([{ address: TARGET, label: 'A' }], OPERATOR);
    const change = { operator: OPERATOR, at: START };
    expect(setup(db).sender.control()).toEqual({
      paused: true,
      pausedChange: change,
      targets: [{ address: TARGET, label: 'A' }],
      targetsChange: change
    });
  });

  it('reads the defaults from a store of an earlier deploy, which has no control key', async () => {
    const db = memoryDatabase();
    db.run('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.run(
      "INSERT INTO meta (key, value) VALUES ('next_nonce', '9'), ('chain_id', '8453'), ('relayer', ?)",
      TEST_EXECUTOR
    );
    const { sender, rows } = setup(db);
    expect(sender.control()).toEqual(DEFAULTS);
    await sender.submit(JOB);
    expect(rows()).toEqual([{ id: JOB.id, nonce: 9 }]);
  });
});

describe('submit on a paused chain', () => {
  it('refuses a new relay before it signs or stores anything', async () => {
    const { db, sender, signed, rows } = setup();
    await sender.pausedWrite(true, OPERATOR);
    const nonce = () => db.run("SELECT value FROM meta WHERE key = 'next_nonce'");
    const before = nonce();
    await expect(sender.submit(JOB)).rejects.toBeInstanceOf(ChainPausedError);
    expect(signed).toEqual([]);
    expect(rows()).toEqual([]);
    expect(nonce()).toEqual(before);
  });

  it('still runs an operator job, so a rebalance is not blocked', async () => {
    const { sender, rows } = setup();
    await sender.pausedWrite(true, OPERATOR);
    const detail = { token: TARGET, amountIn: '5000000', minAmountOut: null };
    await sender.submit({ ...JOB, note: { kind: 'approve', operator: OPERATOR, detail } });
    expect(rows()).toHaveLength(1);
  });

  it('still returns a stored relay when the same relay comes again', async () => {
    const { sender } = setup();
    const stored = await sender.submit(JOB);
    await sender.pausedWrite(true, OPERATOR);
    await expect(sender.submit(JOB)).resolves.toEqual(stored);
  });

  it('lets a pause wait for a submit that is in the exclusive section', async () => {
    const { sender, rows } = setup(memoryDatabase(), 20);
    const order: string[] = [];
    const first = sender.submit(JOB).then(() => order.push('submit'));
    const pause = sender.pausedWrite(true, OPERATOR).then(() => order.push('pause'));
    await Promise.all([first, pause]);
    expect(order).toEqual(['submit', 'pause']);
    expect(rows()).toHaveLength(1);
    await expect(sender.submit(SECOND_JOB)).rejects.toBeInstanceOf(ChainPausedError);
  });

  it('does not stop the timer of a pending relay', async () => {
    const { sender, alarms } = setup();
    await sender.submit(JOB);
    await sender.pausedWrite(true, OPERATOR);
    alarms.length = 0;
    await sender.tick();
    // The tick armed the next alarm, so the Sender still follows the relay.
    expect(alarms).toHaveLength(1);
    expect(sender.get(JOB.id)).toMatchObject({ state: 'pending' });
  });
});
