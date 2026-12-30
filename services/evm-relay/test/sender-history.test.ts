/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { keccak256, parseTransaction, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { TEST_EXECUTOR, TEST_RPC_URL, fakeReceipt, type FakeCost } from './harness';
import { memoryDatabase, type MemoryDatabase } from './sqlite';
import { RpcUnavailableError, readMinedReceipts, type Fetcher, type ReceiptStatus } from '../src/chain';
import { isRecord } from '../src/http';
import type { RetryCall, RetrySimulation } from '../src/retry-simulation';
import {
  CANCEL_AFTER_DEADLINE_MS,
  CANCEL_GAS,
  ESCALATE_AFTER_MS,
  FINAL_ROW_TTL_MS,
  HISTORY_MAX_ROWS,
  HISTORY_PAGE_MAX,
  REPLACE_AFTER_MS,
  RelaySender,
  TICK_INTERVAL_MS,
  type HistoryPage,
  type JobNote,
  type RelayCharge,
  type SubmitJob
} from '../src/sender';
import type { Env } from '../src/types';

const KEY = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const START = 1_700_000_000_000;
const T = TICK_INTERVAL_MS;
const TOKEN: Hex = `0x${'7a'.repeat(20)}`;
const ROUTER: Hex = `0x${'7b'.repeat(20)}`;
const APPROVE_DATA: Hex = `0x095ea7b3${'00'.repeat(12)}${'7b'.repeat(20)}${'00'.repeat(31)}64`;

function idOf(byte: string): Hex {
  return `0x${byte.repeat(32)}`;
}

function addressOf(index: number): Hex {
  return `0x${index.toString(16).padStart(40, '0')}`;
}

function job(overrides: Partial<SubmitJob> = {}): SubmitJob {
  return {
    id: idOf('01'),
    chainId: 8453,
    evmAddress: addressOf(1),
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

const APPROVE_NOTE: JobNote = {
  kind: 'approve',
  operator: 'operator@miden.team',
  detail: { token: TOKEN, amountIn: '5000000', minAmountOut: null }
};

const SWAP_NOTE: JobNote = {
  kind: 'swap',
  operator: 'operator@miden.team',
  detail: { token: TOKEN, amountIn: '5000000', minAmountOut: '1500000000000000' }
};

/** The charge of a relay that pays its fee in the token TOKEN. */
const TOKEN_CHARGE: RelayCharge = {
  token: TOKEN,
  amount: '506000',
  quotedGas: '200000',
  estimatedGas: '190000',
  estimatedCostWei: '209000000000000'
};

/** The charge of a relay that pays its fee in the native coin. */
const NATIVE_CHARGE: RelayCharge = {
  token: `0x${'00'.repeat(20)}`,
  amount: '253000000000000',
  quotedGas: '200000',
  estimatedGas: '200000',
  estimatedCostWei: '220000000000000'
};

const NO_CHARGES = { relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] };

/** A Sender over node:sqlite with a fake chain, a fake alarm and a settable clock. */
class World {
  now = START;
  alarm: number | null = null;
  readonly sent: Hex[] = [];
  /** The answer to each simulation of a late row, and the calls that were simulated. */
  simulation: RetrySimulation = 'succeeds';
  readonly simulated: RetryCall[] = [];
  readonly status = new Map<Hex, ReceiptStatus>();
  readonly costs = new Map<Hex, FakeCost>();
  readonly sender: RelaySender;

  constructor(readonly db: MemoryDatabase = memoryDatabase()) {
    this.sender = new RelaySender({
      sql: db,
      relayer: () => TEST_EXECUTOR,
      sign: transaction => KEY.signTransaction(transaction),
      broadcast: async (_chainId, raw) => {
        this.sent.push(raw);
        return 'accepted';
      },
      receipts: async (_chainId, hashes) =>
        hashes.map(hash => fakeReceipt(this.status.get(hash), this.costs.get(hash))),
      fees: async () => ({ baseFee: 1_000_000_000n, priorityFee: 100_000_000n }),
      simulate: async (_chainId, calls) => {
        this.simulated.push(...calls);
        return calls.map(() => this.simulation);
      },
      alarmAt: async () => this.alarm,
      schedule: async atMs => {
        this.alarm = atMs;
      },
      now: () => this.now
    });
  }

  fire(): Promise<void> {
    this.alarm = null;
    return this.sender.tick();
  }

  async submit(overrides: Partial<SubmitJob> = {}): Promise<Hex> {
    const outcome = await this.sender.submit(job(overrides));
    if (outcome.status !== 'job') throw new Error('The submit was busy');
    return outcome.job.txHash;
  }

  /** Submit a relay of its own address and mine it at once with the cost, if any. */
  async relay(index: number, status: ReceiptStatus, cost?: FakeCost, extra: Partial<SubmitJob> = {}): Promise<Hex> {
    const hash = await this.submit({
      id: idOf(index.toString(16).padStart(2, '0')),
      evmAddress: addressOf(index),
      ...extra
    });
    this.status.set(hash, status);
    if (cost !== undefined) this.costs.set(hash, cost);
    await this.fire();
    return hash;
  }

  page(limit: number, before: number | null = null): HistoryPage {
    return this.sender.history({ limit, before });
  }

  sentAt(index: number): Hex {
    const raw = this.sent[index];
    if (raw === undefined) throw new Error(`No broadcast ${index}`);
    return raw;
  }
}

/** Insert history rows directly, oldest first, for the tests of the page size, the prune and the mean cost. */
function insertHistory(
  db: MemoryDatabase,
  rows: { kind?: string; state?: string; feeWei?: string | null; finishedAt?: number }[]
): void {
  for (const [index, row] of rows.entries())
    db.run(
      `INSERT INTO history (id, kind, state, evm_address, tx_hash, nonce, attempts, created_at, finished_at, gas_used,
        fee_wei, operator, detail) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, NULL, NULL)`,
      idOf('ee'),
      row.kind ?? 'relay',
      row.state ?? 'succeeded',
      addressOf(index + 1),
      idOf('ff'),
      index,
      START,
      row.finishedAt ?? START,
      row.feeWei ?? null
    );
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('RelaySender history', () => {
  it('reads an empty history and zero stats on a Sender that never relayed', () => {
    const world = new World();
    expect(world.page(10)).toEqual({ pending: [], rows: [], nextBefore: null });
    expect(world.sender.stats()).toEqual({
      pending: 0,
      relays: { succeeded: 0, reverted: 0, expired: 0 },
      rebalances: { succeeded: 0, reverted: 0, expired: 0 },
      relaysLast24h: 0,
      gasSpentWei: '0',
      recentRelayCostWei: null,
      charges: { relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] }
    });
  });

  it('records a receipt that a status poll reads once, with its cost and its charge', async () => {
    const world = new World();
    const hash = await world.submit({ charge: TOKEN_CHARGE });
    world.status.set(hash, 'success');
    world.costs.set(hash, { gasUsed: 100_000n, feeWei: 120_000_000_000_000n });
    await expect(world.sender.refresh(idOf('01'))).resolves.toEqual({
      id: idOf('01'),
      state: 'succeeded',
      txHash: hash
    });
    // The next tick and the next poll see a final row: they count nothing again.
    await world.fire();
    await world.sender.refresh(idOf('01'));

    const page = world.page(10);
    expect(page.pending).toEqual([]);
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]).toMatchObject({
      state: 'succeeded',
      txHash: hash,
      gasUsed: '100000',
      feeWei: '120000000000000',
      charge: TOKEN_CHARGE
    });
    expect(world.sender.stats()).toMatchObject({
      pending: 0,
      relays: { succeeded: 1, reverted: 0, expired: 0 },
      gasSpentWei: '120000000000000',
      charges: { relays: 1, usedCostWei: '120000000000000' }
    });
  });

  it('shows a pending relay, then its final row with the cost, and keeps no signed bytes', async () => {
    const world = new World();
    const hash = await world.submit();
    expect(world.page(10)).toEqual({
      pending: [
        {
          id: idOf('01'),
          kind: 'relay',
          state: 'pending',
          evmAddress: addressOf(1),
          txHash: hash,
          nonce: 5,
          attempts: 1,
          createdAt: START,
          finishedAt: null,
          gasUsed: null,
          feeWei: null,
          operator: null,
          detail: null,
          charge: null
        }
      ],
      rows: [],
      nextBefore: null
    });
    expect(world.sender.stats().pending).toBe(1);

    world.status.set(hash, 'success');
    world.costs.set(hash, { gasUsed: 100_000n, feeWei: 120_000_000_000_000n });
    world.now += 5_000;
    await world.fire();
    expect(world.page(10)).toEqual({
      pending: [],
      rows: [
        {
          id: idOf('01'),
          kind: 'relay',
          state: 'succeeded',
          evmAddress: addressOf(1),
          txHash: hash,
          nonce: 5,
          attempts: 1,
          createdAt: START,
          finishedAt: START + 5_000,
          gasUsed: '100000',
          feeWei: '120000000000000',
          operator: null,
          detail: null,
          charge: null
        }
      ],
      nextBefore: null
    });
    const stored = world.db.run('SELECT * FROM history');
    expect(Object.keys(stored[0] ?? {})).not.toContain('raw_tx');
    expect(JSON.stringify(stored)).not.toContain(world.sentAt(0).slice(2));
    expect(world.sender.stats()).toEqual({
      pending: 0,
      relays: { succeeded: 1, reverted: 0, expired: 0 },
      rebalances: { succeeded: 0, reverted: 0, expired: 0 },
      relaysLast24h: 1,
      gasSpentWei: '120000000000000',
      recentRelayCostWei: '120000000000000',
      charges: { relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] }
    });
  });

  it('counts a receipt without a cost, with null cost fields and no change to the gas sum', async () => {
    const world = new World();
    await world.relay(1, 'reverted');
    expect(world.page(10).rows.map(row => [row.state, row.gasUsed, row.feeWei])).toEqual([['reverted', null, null]]);
    expect(world.sender.stats()).toMatchObject({
      relays: { succeeded: 0, reverted: 1, expired: 0 },
      gasSpentWei: '0',
      recentRelayCostWei: null
    });
  });

  it('pages rows that became final in the same millisecond by their cursor, newest first', async () => {
    const world = new World();
    for (const index of [1, 2, 3, 4, 5])
      await world.submit({ id: idOf(`0${index}`), evmAddress: addressOf(index), chainNonce: 0 });
    for (const raw of world.sent) world.status.set(keccak256(raw), 'success');
    await world.fire();

    const first = world.page(2);
    expect(first.rows.map(row => row.nonce)).toEqual([4, 3]);
    expect(first.nextBefore).not.toBeNull();
    const second = world.page(2, first.nextBefore);
    expect(second.pending).toEqual([]);
    expect(second.rows.map(row => row.nonce)).toEqual([2, 1]);
    const third = world.page(2, second.nextBefore);
    expect(third.rows.map(row => row.nonce)).toEqual([0]);
    expect(third.nextBefore).toBeNull();
    expect(world.page(5).nextBefore).toBeNull();
  });

  it('gives the pending rows only on the first page, newest first', async () => {
    const world = new World();
    await world.relay(1, 'success');
    world.now += 1_000;
    await world.submit({ id: idOf('02'), evmAddress: addressOf(2) });
    world.now += 1_000;
    await world.submit({ id: idOf('03'), evmAddress: addressOf(3) });
    const first = world.page(1);
    expect(first.pending.map(row => row.id)).toEqual([idOf('03'), idOf('02')]);
    expect(first.rows.map(row => row.id)).toEqual([idOf('01')]);
    expect(first.nextBefore).toBeNull();
    const [row] = world.db.run('SELECT seq FROM history');
    expect(world.page(1, Number(row?.seq) + 1).pending).toEqual([]);
  });

  it.each([
    [0, 1],
    [-5, 1],
    [Number.NaN, 1],
    [2.7, 2],
    [1_000, HISTORY_PAGE_MAX],
    [Number.POSITIVE_INFINITY, HISTORY_PAGE_MAX]
  ])('clamps a limit of %s to %s rows', (limit, rows) => {
    const world = new World();
    insertHistory(
      world.db,
      Array.from({ length: HISTORY_PAGE_MAX + 5 }, () => ({}))
    );
    expect(world.page(limit).rows).toHaveLength(rows);
  });

  it('refuses a cursor that is not an integer', () => {
    const world = new World();
    expect(() => world.page(10, 1.5)).toThrow(RangeError);
  });
});

describe('RelaySender stats', () => {
  it('counts the relays of the last 24 hours from the history', async () => {
    const world = new World();
    await world.relay(1, 'success');
    world.now += 24 * 60 * 60_000 + 1;
    await world.relay(2, 'success');
    expect(world.sender.stats()).toMatchObject({ relaysLast24h: 1, relays: { succeeded: 2, reverted: 0, expired: 0 } });
  });

  it('takes the mean cost of the latest succeeded relays with a cost, rounded up', () => {
    const world = new World();
    insertHistory(world.db, [
      ...Array.from({ length: 25 }, (_value, index) => ({ feeWei: String(index + 1) })),
      { state: 'reverted', feeWei: '1000' },
      { kind: 'swap', feeWei: '1000' },
      { feeWei: null }
    ]);
    // The latest 20 relays with a cost have the costs 6 to 25: the mean is 15.5.
    expect(world.sender.stats().recentRelayCostWei).toBe('16');
  });

  it('sums the known cost of every kind and outcome', async () => {
    const world = new World();
    await world.relay(1, 'success', { gasUsed: 1n, feeWei: 10n });
    await world.relay(2, 'reverted', { gasUsed: 1n, feeWei: 20n });
    await world.relay(3, 'success');
    expect(world.sender.stats().gasSpentWei).toBe('30');
  });
});

describe('RelaySender operator jobs', () => {
  /** The batch deadline of these tests, 120 seconds after START, in unix seconds. */
  const DEADLINE = START / 1000 + 120;

  it('replaces the fee, then cancels an approve at its nonce, and keeps its note in the history', async () => {
    const world = new World();
    const first = await world.submit({ id: idOf('a1'), evmAddress: TOKEN, data: APPROVE_DATA, note: APPROVE_NOTE });
    expect(world.page(10).pending).toEqual([
      expect.objectContaining({
        kind: 'approve',
        evmAddress: TOKEN,
        txHash: first,
        operator: APPROVE_NOTE.operator,
        detail: APPROVE_NOTE.detail
      })
    ]);
    expect(parseTransaction(world.sentAt(0))).toMatchObject({ to: TOKEN, data: APPROVE_DATA, nonce: 5 });

    // A fee replacement signs the same call to the token at the same nonce.
    world.now = START + ESCALATE_AFTER_MS;
    await world.fire();
    const replacement = parseTransaction(world.sentAt(1));
    expect(replacement).toMatchObject({ type: 'eip1559', to: TOKEN, data: APPROVE_DATA, nonce: 5, gas: 240_000n });
    expect(replacement.value ?? 0n).toBe(0n);
    expect(replacement.maxFeePerGas).toBeGreaterThan(2_100_000_000n);

    world.db.run('UPDATE inflight SET deadline = ?', DEADLINE);
    world.now = DEADLINE * 1000 + CANCEL_AFTER_DEADLINE_MS + 1;
    await world.fire();
    const cancel = world.sentAt(2);
    expect(parseTransaction(cancel)).toMatchObject({ to: TEST_EXECUTOR, nonce: 5, gas: CANCEL_GAS });
    expect(world.page(10).pending[0]).toMatchObject({ kind: 'approve', attempts: 3, txHash: keccak256(cancel) });

    world.status.set(keccak256(cancel), 'success');
    world.costs.set(keccak256(cancel), { gasUsed: 21_000n, feeWei: 50_000_000_000_000n });
    world.now += T;
    await world.fire();
    expect(world.page(10)).toEqual({
      pending: [],
      rows: [
        {
          id: idOf('a1'),
          kind: 'approve',
          state: 'expired',
          evmAddress: TOKEN,
          txHash: keccak256(cancel),
          nonce: 5,
          attempts: 3,
          createdAt: START,
          finishedAt: world.now,
          gasUsed: '21000',
          feeWei: '50000000000000',
          operator: APPROVE_NOTE.operator,
          detail: APPROVE_NOTE.detail,
          charge: null
        }
      ],
      nextBefore: null
    });
    expect(world.db.run('SELECT * FROM job_notes')).toEqual([]);
    expect(world.sender.stats()).toMatchObject({
      relays: { succeeded: 0, reverted: 0, expired: 0 },
      rebalances: { succeeded: 0, reverted: 0, expired: 1 },
      relaysLast24h: 0,
      gasSpentWei: '50000000000000'
    });
  });

  it('allows one pending job per contract and shares the nonce counter with the relays', async () => {
    const world = new World();
    await world.submit({ id: idOf('01'), evmAddress: addressOf(1) });
    await world.submit({ id: idOf('a1'), evmAddress: ROUTER, note: SWAP_NOTE });
    await expect(world.sender.submit(job({ id: idOf('a2'), evmAddress: ROUTER, note: SWAP_NOTE }))).resolves.toEqual({
      status: 'busy',
      id: idOf('a1')
    });
    // Both rows have the same creation time: the higher nonce is the newer one.
    expect(world.page(10).pending.map(row => [row.kind, row.nonce])).toEqual([
      ['swap', 6],
      ['relay', 5]
    ]);

    world.status.set(keccak256(world.sentAt(1)), 'success');
    await world.fire();
    expect(world.page(10).rows).toEqual([
      expect.objectContaining({ kind: 'swap', state: 'succeeded', evmAddress: ROUTER, detail: SWAP_NOTE.detail })
    ]);
    expect(world.sender.stats()).toMatchObject({
      pending: 1,
      relays: { succeeded: 0, reverted: 0, expired: 0 },
      rebalances: { succeeded: 1, reverted: 0, expired: 0 }
    });
  });

  it('deletes a note that has no pending row at the next cleanup', async () => {
    const world = new World();
    world.db.run(
      "INSERT INTO job_notes (id, kind, operator, detail) VALUES (?, 'swap', 'a@miden.team', '{}')",
      idOf('99')
    );
    await world.submit({ id: idOf('a1'), evmAddress: ROUTER, note: SWAP_NOTE });
    expect(world.db.run('SELECT id FROM job_notes')).toEqual([{ id: idOf('a1') }]);
  });
});

describe('RelaySender charges', () => {
  /** The batch deadline of the cancel test, 120 seconds after START, in unix seconds. */
  const DEADLINE = START / 1000 + 120;

  it('shows the charge of a pending relay, keeps it in the history and counts a succeeded relay', async () => {
    const world = new World();
    const hash = await world.submit({ charge: TOKEN_CHARGE });
    expect(world.page(10).pending.map(row => row.charge)).toEqual([TOKEN_CHARGE]);
    expect(world.sender.stats().charges).toEqual(NO_CHARGES);

    world.status.set(hash, 'success');
    world.costs.set(hash, { gasUsed: 180_000n, feeWei: 198_000_000_000_000n });
    await world.fire();
    expect(world.page(10)).toMatchObject({
      pending: [],
      rows: [{ id: idOf('01'), state: 'succeeded', feeWei: '198000000000000', charge: TOKEN_CHARGE }]
    });
    expect(world.db.run('SELECT * FROM pending_charges')).toEqual([]);
    expect(world.sender.stats().charges).toEqual({
      relays: 1,
      estimatedCostWei: '209000000000000',
      usedCostWei: '198000000000000',
      taken: [{ token: TOKEN, amount: '506000' }]
    });
  });

  it('counts a reverted relay with its cost and takes no fee for it', async () => {
    const world = new World();
    await world.relay(1, 'success', { gasUsed: 1n, feeWei: 100n }, { charge: TOKEN_CHARGE });
    await world.relay(2, 'reverted', { gasUsed: 1n, feeWei: 40n }, { charge: TOKEN_CHARGE });
    expect(world.page(10).rows.map(row => [row.state, row.charge])).toEqual([
      ['reverted', TOKEN_CHARGE],
      ['succeeded', TOKEN_CHARGE]
    ]);
    expect(world.sender.stats().charges).toEqual({
      relays: 2,
      estimatedCostWei: '418000000000000',
      usedCostWei: '140',
      taken: [{ token: TOKEN, amount: '506000' }]
    });
  });

  it('counts a relay that expired through a cancel with the cost of the cancel and takes no fee', async () => {
    const world = new World();
    await world.submit({ deadline: DEADLINE, charge: TOKEN_CHARGE });
    world.now = DEADLINE * 1000 + CANCEL_AFTER_DEADLINE_MS + 1;
    await world.fire();
    const cancel = keccak256(world.sentAt(1));
    expect(world.page(10).pending.map(row => [row.txHash, row.charge])).toEqual([[cancel, TOKEN_CHARGE]]);

    world.status.set(cancel, 'success');
    world.costs.set(cancel, { gasUsed: 21_000n, feeWei: 23_000_000_000_000n });
    world.now += T;
    await world.fire();
    expect(world.page(10).rows.map(row => [row.state, row.txHash, row.charge])).toEqual([
      ['expired', cancel, TOKEN_CHARGE]
    ]);
    expect(world.sender.stats().charges).toEqual({
      relays: 1,
      estimatedCostWei: '209000000000000',
      usedCostWei: '23000000000000',
      taken: []
    });
  });

  it('keeps one fee total per token, counts a relay without a known cost, and ignores a relay without a charge', async () => {
    const world = new World();
    await world.relay(1, 'success', { gasUsed: 1n, feeWei: 5n }, { charge: TOKEN_CHARGE });
    await world.relay(2, 'success', undefined, { charge: NATIVE_CHARGE });
    await world.relay(3, 'success', { gasUsed: 1n, feeWei: 7n }, { charge: TOKEN_CHARGE });
    await world.relay(4, 'success', { gasUsed: 1n, feeWei: 1_000n });
    expect(world.sender.stats()).toMatchObject({
      gasSpentWei: '1012',
      charges: {
        relays: 3,
        estimatedCostWei: '638000000000000',
        usedCostWei: '12',
        taken: [
          { token: NATIVE_CHARGE.token, amount: '253000000000000' },
          { token: TOKEN, amount: '1012000' }
        ]
      }
    });
    expect(world.page(10).rows.map(row => row.charge)).toEqual([null, TOKEN_CHARGE, NATIVE_CHARGE, TOKEN_CHARGE]);
  });

  it('keeps the totals after the prune and deletes the charges of the pruned rows', async () => {
    const world = new World();
    await world.relay(1, 'success', { gasUsed: 1n, feeWei: 9n }, { charge: TOKEN_CHARGE });
    world.db.run(
      "INSERT INTO pending_charges (id, token, amount, quoted_gas, estimated_gas, estimated_cost_wei) VALUES (?, ?, '1', '1', '1', '1')",
      idOf('99'),
      TOKEN
    );
    insertHistory(
      world.db,
      Array.from({ length: HISTORY_MAX_ROWS }, () => ({}))
    );
    await world.submit({ id: idOf('02'), evmAddress: addressOf(2) });
    expect(world.db.run('SELECT * FROM history_charges')).toEqual([]);
    expect(world.db.run('SELECT * FROM pending_charges')).toEqual([]);
    expect(world.sender.stats().charges).toEqual({
      relays: 1,
      estimatedCostWei: '209000000000000',
      usedCostWei: '9',
      taken: [{ token: TOKEN, amount: '506000' }]
    });
  });

  it('works on a store that has only the tables of the first history release', async () => {
    const first = new World();
    await first.relay(1, 'success', { gasUsed: 1n, feeWei: 3n });
    await first.submit({ id: idOf('a1'), evmAddress: ROUTER, note: SWAP_NOTE });
    for (const table of ['pending_charges', 'history_charges', 'charge_taken']) first.db.run(`DROP TABLE ${table}`);

    const world = new World(first.db);
    expect(world.page(10)).toMatchObject({
      pending: [{ id: idOf('a1'), kind: 'swap', charge: null }],
      rows: [{ id: idOf('01'), state: 'succeeded', charge: null }]
    });
    expect(world.sender.stats()).toMatchObject({ gasSpentWei: '3', charges: NO_CHARGES });

    world.status.set(keccak256(first.sentAt(1)), 'success');
    await world.relay(2, 'success', { gasUsed: 1n, feeWei: 4n }, { charge: NATIVE_CHARGE });
    expect(world.page(10).rows.map(row => [row.id, row.charge])).toEqual([
      [idOf('02'), NATIVE_CHARGE],
      [idOf('a1'), null],
      [idOf('01'), null]
    ]);
    expect(world.sender.stats()).toMatchObject({
      gasSpentWei: '7',
      charges: { relays: 1, usedCostWei: '4', taken: [{ token: NATIVE_CHARGE.token, amount: '253000000000000' }] }
    });
  });
});

describe('RelaySender history prune', () => {
  it('keeps the newest history rows and the lifetime counts after the final rows are deleted', async () => {
    const world = new World();
    await world.relay(1, 'success', { gasUsed: 1n, feeWei: 7n });
    insertHistory(
      world.db,
      Array.from({ length: HISTORY_MAX_ROWS + 4 }, () => ({}))
    );
    world.now += FINAL_ROW_TTL_MS + 1;
    await world.submit({ id: idOf('02'), evmAddress: addressOf(2) });

    const seqs = world.db.run('SELECT seq FROM history ORDER BY seq').map(row => Number(row.seq));
    expect(seqs).toHaveLength(HISTORY_MAX_ROWS);
    expect(seqs[0]).toBe(6);
    expect(seqs.at(-1)).toBe(HISTORY_MAX_ROWS + 5);
    expect(world.db.run('SELECT id FROM inflight')).toEqual([{ id: idOf('02') }]);
    expect(world.sender.stats()).toMatchObject({
      pending: 1,
      relays: { succeeded: 1, reverted: 0, expired: 0 },
      gasSpentWei: '7'
    });
  });
});

describe('RelaySender on a store of the first deploy', () => {
  /** The schema of the first deploy: only `meta` and `inflight`. */
  const OLD_SCHEMA = [
    'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
    `CREATE TABLE inflight (
      id TEXT PRIMARY KEY,
      evm_address TEXT NOT NULL,
      relayer TEXT NOT NULL,
      tx_hash TEXT NOT NULL,
      sent_hashes TEXT NOT NULL,
      cancel_hashes TEXT NOT NULL DEFAULT '[]',
      raw_tx TEXT,
      nonce INTEGER NOT NULL,
      max_fee TEXT NOT NULL,
      max_priority_fee TEXT NOT NULL,
      deadline INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'succeeded', 'reverted', 'expired')),
      attempts INTEGER NOT NULL,
      nonce_used INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      signed_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK (state <> 'pending' OR raw_tx IS NOT NULL)
    )`,
    "CREATE UNIQUE INDEX inflight_open_address ON inflight (evm_address) WHERE state = 'pending'",
    "CREATE UNIQUE INDEX inflight_pending_nonce ON inflight (relayer, nonce) WHERE state = 'pending'"
  ];

  it('keeps the old rows and columns, shows the pending row and records its receipt', async () => {
    const db = memoryDatabase();
    for (const statement of OLD_SCHEMA) db.run(statement);
    const raw = await KEY.signTransaction({
      type: 'eip1559',
      chainId: 8453,
      nonce: 7,
      to: addressOf(1),
      data: '0xdeadbeef',
      value: 0n,
      gas: 240_000n,
      maxFeePerGas: 2_100_000_000n,
      maxPriorityFeePerGas: 100_000_000n
    });
    const hash = keccak256(raw);
    const insert = `INSERT INTO inflight (id, evm_address, relayer, tx_hash, sent_hashes, raw_tx, nonce, max_fee,
      max_priority_fee, deadline, state, attempts, created_at, signed_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, '2100000000', '100000000', 1900000000, ?, 1, ?, ?, ?)`;
    db.run(
      insert,
      idOf('01'),
      addressOf(1),
      TEST_EXECUTOR,
      hash,
      JSON.stringify([hash]),
      raw,
      7,
      'pending',
      START,
      START,
      START
    );
    db.run(
      insert,
      idOf('02'),
      addressOf(2),
      TEST_EXECUTOR,
      idOf('cc'),
      JSON.stringify([idOf('cc')]),
      null,
      6,
      'succeeded',
      START,
      START,
      START
    );
    db.run(
      "INSERT INTO meta (key, value) VALUES ('next_nonce', '8'), ('chain_id', '8453'), ('relayer', ?)",
      TEST_EXECUTOR
    );
    const columns = db.run('PRAGMA table_info(inflight)');

    const world = new World(db);
    // The old columns stay as they are. The Sender adds only `revert_seen` and `sponsored_recovery`, and
    // a stored row has 0 in them.
    expect(db.run('PRAGMA table_info(inflight)')).toEqual([
      ...columns,
      expect.objectContaining({ name: 'revert_seen', type: 'INTEGER', notnull: 1, dflt_value: '0' }),
      expect.objectContaining({ name: 'sponsored_recovery', type: 'INTEGER', notnull: 1, dflt_value: '0' })
    ]);
    expect(db.run('SELECT id, revert_seen FROM inflight ORDER BY id')).toEqual([
      { id: idOf('01'), revert_seen: 0 },
      { id: idOf('02'), revert_seen: 0 }
    ]);
    expect(world.page(10)).toEqual({
      pending: [expect.objectContaining({ id: idOf('01'), kind: 'relay', state: 'pending', nonce: 7, txHash: hash })],
      rows: [],
      nextBefore: null
    });
    expect(world.sender.stats()).toMatchObject({ pending: 1, relays: { succeeded: 0, reverted: 0, expired: 0 } });

    world.status.set(hash, 'success');
    await world.fire();
    expect(world.page(10).rows).toEqual([expect.objectContaining({ id: idOf('01'), state: 'succeeded', nonce: 7 })]);
    expect(world.sender.get(idOf('02'))).toEqual({ id: idOf('02'), state: 'succeeded', txHash: idOf('cc') });

    await world.submit({ id: idOf('03'), evmAddress: addressOf(3), chainNonce: 0 });
    expect(world.page(10).pending.map(row => row.nonce)).toEqual([8]);
    expect(world.sender.stats()).toMatchObject({ pending: 1, relays: { succeeded: 1, reverted: 0, expired: 0 } });
  });
});

describe('readMinedReceipts', () => {
  const ENV: Env = Object.assign({ GAS_MODE: 'sponsor' }, { RPC_URL_8453: TEST_RPC_URL });

  /** A node that answers each receipt read from the map, and null for an unknown hash. */
  function node(receipts: Map<string, unknown>): Fetcher {
    return async (_url, init) => {
      const calls: unknown = JSON.parse(String(init.body));
      if (!Array.isArray(calls)) throw new Error('The request is not a batch');
      const answers = calls.map((call: unknown) => {
        if (!isRecord(call) || !Array.isArray(call.params)) throw new Error('The call has no params');
        return { jsonrpc: '2.0', id: call.id, result: receipts.get(String(call.params[0])) ?? null };
      });
      return new Response(JSON.stringify(answers));
    };
  }

  const hash = (byte: string): Hex => `0x${byte.repeat(32)}`;

  it('reads the gas used and the cost, with the L1 fee when the receipt has one', async () => {
    const receipts = new Map<string, unknown>([
      [hash('01'), { status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x3b9aca00' }],
      [hash('02'), { status: '0x0', gasUsed: '0x5208', effectiveGasPrice: '0x3b9aca00', l1Fee: '0x64' }],
      [hash('03'), { status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x1', l1Fee: null }]
    ]);
    await expect(
      readMinedReceipts(ENV, 8453, [hash('01'), hash('09'), hash('02'), hash('03')], node(receipts))
    ).resolves.toEqual([
      { status: 'success', gasUsed: 21_000n, feeWei: 21_000_000_000_000n },
      null,
      { status: 'reverted', gasUsed: 21_000n, feeWei: 21_000_000_000_100n },
      { status: 'success', gasUsed: 21_000n, feeWei: 21_000n }
    ]);
  });

  it.each<[string, Record<string, unknown>, bigint | null]>([
    ['no cost fields', {}, null],
    ['no gas price', { gasUsed: '0x5208' }, 21_000n],
    ['a gas used that does not decode', { gasUsed: '0xzz', effectiveGasPrice: '0x1' }, null],
    ['an empty quantity', { gasUsed: '0x', effectiveGasPrice: '0x1' }, null],
    ['a number in place of hex', { gasUsed: 21_000, effectiveGasPrice: '0x1' }, null],
    ['an L1 fee that does not decode', { gasUsed: '0x5208', effectiveGasPrice: '0x1', l1Fee: 'lots' }, 21_000n],
    ['a value above 256 bits', { gasUsed: `0x1${'0'.repeat(64)}`, effectiveGasPrice: '0x1' }, null]
  ])('reads a receipt with %s as mined without a cost', async (_name, fields, gasUsed) => {
    const receipts = new Map<string, unknown>([[hash('01'), { status: '0x1', ...fields }]]);
    await expect(readMinedReceipts(ENV, 8453, [hash('01')], node(receipts))).resolves.toEqual([
      { status: 'success', gasUsed, feeWei: null }
    ]);
  });

  it('still fails on a receipt without a status, whatever its cost fields', async () => {
    const receipts = new Map<string, unknown>([[hash('01'), { gasUsed: '0x5208', effectiveGasPrice: '0x1' }]]);
    await expect(readMinedReceipts(ENV, 8453, [hash('01')], node(receipts))).rejects.toBeInstanceOf(
      RpcUnavailableError
    );
  });
});

describe('RelaySender gas bridge', () => {
  const DEPOSIT: Hex = `0x${'d0'.repeat(20)}`;
  const VALUE = 50_000_000_000_000_000n;
  const BRIDGE_NOTE: JobNote = {
    kind: 'bridge',
    operator: 'operator@miden.team',
    detail: { toChainId: 137, amountIn: VALUE.toString(), minAmountOut: '1000000000000000000', depositAddress: DEPOSIT }
  };
  const bridgeJob = (overrides: Partial<SubmitJob> = {}): Partial<SubmitJob> => ({
    id: idOf('b1'),
    evmAddress: DEPOSIT,
    data: '0x',
    gas: 25_200n,
    value: VALUE,
    note: BRIDGE_NOTE,
    ...overrides
  });

  it('signs the value of a bridge and reads the row back as `bridge` from pending and from history', async () => {
    const world = new World();
    const hash = await world.submit(bridgeJob());
    const signed = parseTransaction(world.sentAt(0));
    expect(signed.value).toBe(VALUE);
    expect(signed.to?.toLowerCase()).toBe(DEPOSIT);
    expect(signed.data ?? '0x').toBe('0x');
    expect(world.page(10).pending).toEqual([
      expect.objectContaining({
        kind: 'bridge',
        evmAddress: DEPOSIT,
        operator: BRIDGE_NOTE.operator,
        detail: BRIDGE_NOTE.detail
      })
    ]);
    // The storage keeps a bridge as `swap`: the deployed tables accept no other kind.
    expect(world.db.run('SELECT kind FROM job_notes')).toEqual([{ kind: 'swap' }]);

    world.status.set(hash, 'success');
    await world.fire();
    expect(world.page(10).rows).toEqual([
      expect.objectContaining({ kind: 'bridge', state: 'succeeded', detail: BRIDGE_NOTE.detail })
    ]);
    expect(world.db.run('SELECT kind FROM history')).toEqual([{ kind: 'swap' }]);
    expect(world.db.run('SELECT kind, state, count FROM outcome_counts')).toEqual([
      { kind: 'swap', state: 'succeeded', count: 1 }
    ]);
    expect(world.sender.stats()).toMatchObject({
      relays: { succeeded: 0, reverted: 0, expired: 0 },
      rebalances: { succeeded: 1, reverted: 0, expired: 0 }
    });
  });

  it('keeps a relay and a swap as they were next to a bridge', async () => {
    const world = new World();
    await world.submit({ id: idOf('01'), evmAddress: addressOf(1) });
    await world.submit({ id: idOf('a1'), evmAddress: ROUTER, note: SWAP_NOTE });
    await world.submit(bridgeJob());
    expect(world.page(10).pending.map(row => [row.kind, row.detail])).toEqual([
      ['bridge', BRIDGE_NOTE.detail],
      ['swap', SWAP_NOTE.detail],
      ['relay', null]
    ]);
    for (const raw of world.sent.slice(0, 2)) expect(parseTransaction(raw).value ?? 0n).toBe(0n);
  });

  it('keeps the value in a fee replacement', async () => {
    const world = new World();
    await world.submit(bridgeJob());
    world.now = START + ESCALATE_AFTER_MS;
    await world.fire();
    expect(world.simulated).toEqual([expect.objectContaining({ from: TEST_EXECUTOR, value: VALUE })]);
    const replaced = parseTransaction(world.sentAt(1));
    expect(world.sentAt(1)).not.toBe(world.sentAt(0));
    expect(replaced.value).toBe(VALUE);
    expect(replaced.nonce).toBe(5);
    expect(replaced.maxFeePerGas).toBe(4_100_000_000n);
    expect(world.page(10).pending.map(row => row.attempts)).toEqual([2]);
  });

  it('cancels a late bridge that reverts in two simulations, and the cancel carries no value', async () => {
    const world = new World();
    await world.submit(bridgeJob());
    world.simulation = 'reverts';
    world.now = START + REPLACE_AFTER_MS;
    await world.fire();
    // The first revert sends the same bytes again.
    expect(world.sentAt(1)).toBe(world.sentAt(0));
    world.now += T;
    await world.fire();
    const cancel = world.sentAt(2);
    expect(parseTransaction(cancel)).toMatchObject({ to: TEST_EXECUTOR, nonce: 5, gas: CANCEL_GAS });
    expect(parseTransaction(cancel).value ?? 0n).toBe(0n);

    world.status.set(keccak256(cancel), 'success');
    world.now += T;
    await world.fire();
    expect(world.page(10).rows).toEqual([expect.objectContaining({ kind: 'bridge', state: 'expired' })]);
  });

  it('refuses a value on a relay and on a rebalance, before it signs or stores anything', async () => {
    const world = new World();
    await expect(world.sender.submit(job({ value: 1n }))).rejects.toThrow('Only a gas bridge job can carry value.');
    await expect(
      world.sender.submit(job({ id: idOf('a1'), evmAddress: ROUTER, note: SWAP_NOTE, value: 1n }))
    ).rejects.toThrow('Only a gas bridge job can carry value.');
    await expect(world.sender.submit(job({ value: -1n }))).rejects.toBeInstanceOf(RangeError);
    expect(world.sent).toEqual([]);
    expect(world.db.run('SELECT id FROM inflight')).toEqual([]);
    // A value of 0 is a relay as before.
    await expect(world.submit({ value: 0n })).resolves.toMatch(/^0x/);
  });

  it('does not sign a row again whose bytes carry a value when its note is not a bridge', async () => {
    const world = new World();
    await world.submit(bridgeJob());
    world.db.run(
      'UPDATE job_notes SET detail = ? WHERE id = ?',
      JSON.stringify({ token: TOKEN, amountIn: '1', minAmountOut: null }),
      idOf('b1')
    );
    world.now = START + REPLACE_AFTER_MS;
    await world.fire();
    // The decode refuses the bytes, so the tick sends the stored bytes again.
    expect(world.sentAt(1)).toBe(world.sentAt(0));
    expect(world.page(10).pending.map(row => row.attempts)).toEqual([1]);
  });

  it('refuses a stored bridge detail on a row of another stored kind', async () => {
    const world = new World();
    await world.submit(bridgeJob());
    world.db.run("UPDATE job_notes SET kind = 'approve' WHERE id = ?", idOf('b1'));
    expect(() => world.page(10)).toThrow('The stored relay has a bad value.');
  });
});
