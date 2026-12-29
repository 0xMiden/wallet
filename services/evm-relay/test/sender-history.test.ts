/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { keccak256, parseTransaction, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { TEST_EXECUTOR, TEST_RPC_URL, fakeReceipt, type FakeCost } from './harness';
import { memoryDatabase, type MemoryDatabase } from './sqlite';
import { readMinedReceipts, type Fetcher, type ReceiptStatus } from '../src/chain';
import { isRecord } from '../src/http';
import type { RetryCall, RetrySimulation } from '../src/retry-simulation';
import {
  CANCEL_AFTER_DEADLINE_MS,
  CANCEL_GAS,
  ESCALATE_AFTER_MS,
  FINAL_ROW_TTL_MS,
  HISTORY_MAX_ROWS,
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
/** A batch deadline 120 seconds after START, in unix seconds. */
const DEADLINE = START / 1000 + 120;
const TOKEN: Hex = `0x${'7a'.repeat(20)}`;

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
    ...overrides
  };
}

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

  /** Move the clock and run the alarm. */
  fire(later = 0): Promise<void> {
    this.now += later;
    this.alarm = null;
    return this.sender.tick();
  }

  async submit(overrides: Partial<SubmitJob> = {}): Promise<Hex> {
    const outcome = await this.sender.submit(job(overrides));
    if (outcome.status !== 'job') throw new Error('The submit was busy');
    return outcome.job.txHash;
  }

  /** Mine a transaction with the cost, if any. The next tick or poll reads its receipt. */
  mine(hash: Hex, status: ReceiptStatus, cost?: FakeCost): void {
    this.status.set(hash, status);
    if (cost !== undefined) this.costs.set(hash, cost);
  }

  /** Submit a relay of its own address and mine it at once. */
  async relay(index: number, status: ReceiptStatus, feeWei?: bigint, charge?: RelayCharge): Promise<void> {
    const id = idOf(index.toString(16).padStart(2, '0'));
    const hash = await this.submit({ id, evmAddress: addressOf(index), ...(charge === undefined ? {} : { charge }) });
    this.mine(hash, status, feeWei === undefined ? undefined : { gasUsed: 1n, feeWei });
    await this.fire();
  }

  page(limit = 10, before: number | null = null): HistoryPage {
    return this.sender.history({ limit, before });
  }

  sentAt(index: number): Hex {
    const raw = this.sent[index];
    if (raw === undefined) throw new Error(`No broadcast ${index}`);
    return raw;
  }
}

/** Insert history rows directly, oldest first, for the tests of the prune and the mean cost. */
function insertHistory(db: MemoryDatabase, rows: { kind?: string; state?: string; feeWei?: string | null }[]): void {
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
      START,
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

describe('RelaySender history and counts of the relays', () => {
  it('counts a relay once when a tick finishes it while a poll reads its receipt', async () => {
    const world = new World();
    const hash = await world.submit({ charge: TOKEN_CHARGE });
    world.mine(hash, 'success', { gasUsed: 100_000n, feeWei: 120_000_000_000_000n });
    // The tick starts first, so it finishes the row before the poll can store the same receipt.
    await Promise.all([world.fire(), world.sender.refresh(idOf('01'))]);

    expect(world.page().rows).toHaveLength(1);
    expect(world.sender.stats()).toMatchObject({
      relays: { succeeded: 1 },
      gasSpentWei: '120000000000000',
      charges: { relays: 1, taken: [{ token: TOKEN, amount: '506000' }] }
    });
  });

  it('records a receipt that a status poll reads once, with its cost and its charge', async () => {
    const world = new World();
    const hash = await world.submit({ charge: TOKEN_CHARGE });
    world.mine(hash, 'success', { gasUsed: 100_000n, feeWei: 120_000_000_000_000n });
    await expect(world.sender.refresh(idOf('01'))).resolves.toEqual({
      id: idOf('01'),
      state: 'succeeded',
      txHash: hash
    });
    expect(world.db.run('SELECT * FROM pending_charges')).toEqual([]);
    // The next tick and the next poll see a final row: they count nothing again.
    await world.fire();
    await world.sender.refresh(idOf('01'));

    const page = world.page();
    expect(page.pending).toEqual([]);
    expect(page.rows).toEqual([
      expect.objectContaining({
        state: 'succeeded',
        txHash: hash,
        gasUsed: '100000',
        feeWei: '120000000000000',
        charge: TOKEN_CHARGE
      })
    ]);
    expect(world.sender.stats()).toMatchObject({
      pending: 0,
      relays: { succeeded: 1, reverted: 0, expired: 0 },
      gasSpentWei: '120000000000000',
      charges: {
        relays: 1,
        estimatedCostWei: '209000000000000',
        usedCostWei: '120000000000000',
        taken: [{ token: TOKEN, amount: '506000' }]
      }
    });
  });

  it('shows a pending relay, then its final row with the cost, and keeps no signed bytes', async () => {
    const world = new World();
    const hash = await world.submit();
    const row = {
      id: idOf('01'),
      kind: 'relay',
      evmAddress: addressOf(1),
      txHash: hash,
      nonce: 5,
      attempts: 1,
      createdAt: START,
      operator: null,
      detail: null,
      charge: null
    };
    expect(world.page()).toEqual({
      pending: [{ ...row, state: 'pending', finishedAt: null, gasUsed: null, feeWei: null }],
      rows: [],
      nextBefore: null
    });
    expect(world.sender.stats().pending).toBe(1);

    world.mine(hash, 'success', { gasUsed: 100_000n, feeWei: 120_000_000_000_000n });
    await world.fire(5_000);
    const final = { state: 'succeeded', finishedAt: START + 5_000, gasUsed: '100000', feeWei: '120000000000000' };
    expect(world.page()).toEqual({ pending: [], rows: [{ ...row, ...final }], nextBefore: null });
    for (const table of ['history', 'inflight'])
      expect(JSON.stringify(world.db.run(`SELECT * FROM ${table}`))).not.toContain(world.sentAt(0).slice(2));
    expect(world.sender.stats()).toMatchObject({ pending: 0, relaysLast24h: 1, recentRelayCostWei: '120000000000000' });
  });

  it('pages rows that became final in the same millisecond by their cursor, newest first', async () => {
    const world = new World();
    for (const index of [1, 2, 3, 4, 5])
      await world.submit({ id: idOf(`0${index}`), evmAddress: addressOf(index), chainNonce: 0 });
    for (const raw of world.sent) world.mine(keccak256(raw), 'success');
    await world.fire();

    const first = world.page(2);
    const second = world.page(2, first.nextBefore);
    const third = world.page(2, second.nextBefore);
    expect([first, second, third].map(page => page.rows.map(row => row.nonce))).toEqual([[4, 3], [2, 1], [0]]);
    expect(third.nextBefore).toBeNull();
    expect(world.page(5).nextBefore).toBeNull();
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

  it('counts a reverted relay with its cost and takes no fee for it', async () => {
    const world = new World();
    await world.relay(1, 'success', 100n, TOKEN_CHARGE);
    await world.relay(2, 'reverted', 40n, TOKEN_CHARGE);
    expect(world.page().rows.map(row => [row.state, row.charge])).toEqual([
      ['reverted', TOKEN_CHARGE],
      ['succeeded', TOKEN_CHARGE]
    ]);
    expect(world.sender.stats()).toMatchObject({
      relays: { succeeded: 1, reverted: 1, expired: 0 },
      charges: {
        relays: 2,
        estimatedCostWei: '418000000000000',
        usedCostWei: '140',
        taken: [{ token: TOKEN, amount: '506000' }]
      }
    });
  });

  it('counts a relay that expired through a cancel with the cost of the cancel and takes no fee', async () => {
    const world = new World();
    await world.submit({ deadline: DEADLINE, charge: TOKEN_CHARGE });
    await world.fire(DEADLINE * 1000 - START + CANCEL_AFTER_DEADLINE_MS + 1);
    const cancel = keccak256(world.sentAt(1));
    expect(world.page().pending.map(row => [row.txHash, row.charge])).toEqual([[cancel, TOKEN_CHARGE]]);

    world.mine(cancel, 'success', { gasUsed: 21_000n, feeWei: 23_000_000_000_000n });
    await world.fire(TICK_INTERVAL_MS);
    expect(world.page().rows.map(row => [row.state, row.txHash, row.charge])).toEqual([
      ['expired', cancel, TOKEN_CHARGE]
    ]);
    expect(world.sender.stats()).toMatchObject({
      relays: { succeeded: 0, reverted: 0, expired: 1 },
      charges: { relays: 1, estimatedCostWei: '209000000000000', usedCostWei: '23000000000000', taken: [] }
    });
  });

  it('keeps one fee total per token, counts a relay without a known cost, and ignores a relay without a charge', async () => {
    const world = new World();
    await world.relay(1, 'success', 5n, TOKEN_CHARGE);
    await world.relay(2, 'success', undefined, NATIVE_CHARGE);
    await world.relay(3, 'success', 7n, TOKEN_CHARGE);
    await world.relay(4, 'success', 1_000n);
    expect(world.sender.stats()).toMatchObject({
      relays: { succeeded: 4, reverted: 0, expired: 0 },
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
    expect(world.page().rows.map(row => row.charge)).toEqual([null, TOKEN_CHARGE, NATIVE_CHARGE, TOKEN_CHARGE]);
  });

  it('keeps the newest history rows and the lifetime counts after the final rows are deleted', async () => {
    const world = new World();
    await world.relay(1, 'success', 7n);
    insertHistory(
      world.db,
      Array.from({ length: HISTORY_MAX_ROWS + 4 }, () => ({}))
    );
    world.now += FINAL_ROW_TTL_MS + 1;
    await world.submit({ id: idOf('02'), evmAddress: addressOf(2) });

    const seqs = world.db.run('SELECT seq FROM history ORDER BY seq').map(row => Number(row.seq));
    expect([seqs.length, seqs[0], seqs.at(-1)]).toEqual([HISTORY_MAX_ROWS, 6, HISTORY_MAX_ROWS + 5]);
    expect(world.db.run('SELECT id FROM inflight')).toEqual([{ id: idOf('02') }]);
    expect(world.sender.stats()).toMatchObject({
      pending: 1,
      relays: { succeeded: 1, reverted: 0, expired: 0 },
      gasSpentWei: '7'
    });
  });

  it('keeps the totals after the prune and deletes the charges of the pruned rows', async () => {
    const world = new World();
    await world.relay(1, 'success', 9n, TOKEN_CHARGE);
    // A pending charge with no pending row, which nothing reads.
    world.db.run(
      `INSERT INTO pending_charges (id, token, amount, quoted_gas, estimated_gas, estimated_cost_wei)
        VALUES (?, ?, '1', '1', '1', '1')`,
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
});

describe('RelaySender on a store of an earlier deploy', () => {
  it('works on a store that has only the tables of the first history release', async () => {
    const first = new World();
    await first.relay(1, 'success', 3n);
    const pending = await first.submit({ id: idOf('0a'), evmAddress: addressOf(10) });
    for (const table of ['pending_charges', 'history_charges', 'charge_taken']) first.db.run(`DROP TABLE ${table}`);

    const world = new World(first.db);
    expect(world.page()).toMatchObject({
      pending: [{ id: idOf('0a'), charge: null }],
      rows: [{ id: idOf('01'), state: 'succeeded', charge: null }]
    });
    expect(world.sender.stats()).toMatchObject({
      gasSpentWei: '3',
      charges: { relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] }
    });

    world.mine(pending, 'success');
    await world.relay(2, 'success', 4n, NATIVE_CHARGE);
    expect(world.page().rows.map(row => [row.id, row.charge])).toEqual([
      [idOf('02'), NATIVE_CHARGE],
      [idOf('0a'), null],
      [idOf('01'), null]
    ]);
    expect(world.sender.stats()).toMatchObject({
      gasSpentWei: '7',
      charges: { relays: 1, usedCostWei: '4', taken: [{ token: NATIVE_CHARGE.token, amount: '253000000000000' }] }
    });
  });

  /** The schema of the first deploy: only `meta` and `inflight`. */
  const FIRST_SCHEMA = [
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
    for (const statement of FIRST_SCHEMA) db.run(statement);
    const signer = new World();
    const hash = await signer.submit({ chainNonce: 7 });
    const insert = (index: number, state: string, nonce: number, txHash: Hex, raw: Hex | null) =>
      db.run(
        `INSERT INTO inflight (id, evm_address, relayer, tx_hash, sent_hashes, raw_tx, nonce, max_fee,
          max_priority_fee, deadline, state, attempts, created_at, signed_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, '2100000000', '100000000', 1900000000, ?, 1, ?, ?, ?)`,
        idOf(`0${index}`),
        addressOf(index),
        TEST_EXECUTOR,
        txHash,
        JSON.stringify([txHash]),
        raw,
        nonce,
        state,
        START,
        START,
        START
      );
    insert(1, 'pending', 7, hash, signer.sentAt(0));
    insert(2, 'succeeded', 6, idOf('cc'), null);
    db.run(
      "INSERT INTO meta (key, value) VALUES ('next_nonce', '8'), ('chain_id', '8453'), ('relayer', ?)",
      TEST_EXECUTOR
    );
    const columns = db.run('PRAGMA table_info(inflight)');

    const world = new World(db);
    // The old columns stay as they are. The Sender adds only `revert_seen`, and a stored row has 0 in it.
    expect(db.run('PRAGMA table_info(inflight)')).toEqual([
      ...columns,
      expect.objectContaining({ name: 'revert_seen', type: 'INTEGER', notnull: 1, dflt_value: '0' })
    ]);
    expect(db.run('SELECT revert_seen FROM inflight')).toEqual([{ revert_seen: 0 }, { revert_seen: 0 }]);
    expect(world.page()).toMatchObject({
      pending: [{ id: idOf('01'), kind: 'relay', nonce: 7, txHash: hash }],
      rows: []
    });

    world.mine(hash, 'success');
    await world.fire();
    expect(world.page()).toMatchObject({ pending: [], rows: [{ id: idOf('01'), state: 'succeeded', nonce: 7 }] });
    expect(world.sender.get(idOf('02'))).toEqual({ id: idOf('02'), state: 'succeeded', txHash: idOf('cc') });
    // The nonce counter goes on, and the old final row is not in the counts.
    await world.submit({ id: idOf('03'), evmAddress: addressOf(3), chainNonce: 0 });
    expect(world.page().pending.map(row => row.nonce)).toEqual([8]);
    expect(world.sender.stats()).toMatchObject({ pending: 1, relays: { succeeded: 1, reverted: 0, expired: 0 } });
  });
});

describe('readMinedReceipts', () => {
  const ENV: Env = Object.assign({ GAS_MODE: 'sponsor' }, { RPC_URL_8453: TEST_RPC_URL });

  /** The receipts that the reader gives for the node answers, in order. */
  function read(...receipts: unknown[]) {
    const node: Fetcher = async (_url, init) => {
      const calls: unknown = JSON.parse(String(init.body));
      if (!Array.isArray(calls)) throw new Error('The request is not a batch');
      return Response.json(
        calls.map((call: unknown) => {
          if (!isRecord(call) || !Array.isArray(call.params)) throw new Error('The call has no params');
          return { jsonrpc: '2.0', id: call.id, result: receipts[Number(call.params[0])] };
        })
      );
    };
    // Each hash is the index of its receipt.
    const hashes = receipts.map((_receipt, index): Hex => `0x${index.toString(16).padStart(64, '0')}`);
    return readMinedReceipts(ENV, 8453, hashes, node);
  }

  it('reads the gas used and the cost, with the L1 fee when the receipt has one', async () => {
    await expect(
      read(
        { status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x3b9aca00' },
        null,
        { status: '0x0', gasUsed: '0x5208', effectiveGasPrice: '0x3b9aca00', l1Fee: '0x64' },
        { status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x1', l1Fee: null }
      )
    ).resolves.toEqual([
      { status: 'success', gasUsed: 21_000n, feeWei: 21_000_000_000_000n },
      null,
      { status: 'reverted', gasUsed: 21_000n, feeWei: 21_000_000_000_100n },
      { status: 'success', gasUsed: 21_000n, feeWei: 21_000n }
    ]);
  });

  it.each<[string, Record<string, unknown>, bigint | null]>([
    ['no cost fields', {}, null],
    ['an L1 fee that does not decode', { gasUsed: '0x5208', effectiveGasPrice: '0x1', l1Fee: 'lots' }, 21_000n]
  ])('reads a receipt with %s as mined without a cost', async (_name, fields, gasUsed) => {
    await expect(read({ status: '0x1', ...fields })).resolves.toEqual([{ status: 'success', gasUsed, feeWei: null }]);
  });
});

describe('RelaySender operator jobs: the rebalance and the gas bridge', () => {
  const OPERATOR = 'operator@miden.team';
  const ROUTER: Hex = `0x${'7b'.repeat(20)}`;
  const APPROVE_DATA: Hex = `0x095ea7b3${'00'.repeat(12)}${'7b'.repeat(20)}${'00'.repeat(31)}64`;
  const APPROVE_NOTE: JobNote = {
    kind: 'approve',
    operator: OPERATOR,
    detail: { token: TOKEN, amountIn: '5000000', minAmountOut: null }
  };
  const SWAP_NOTE: JobNote = {
    kind: 'swap',
    operator: OPERATOR,
    detail: { token: TOKEN, amountIn: '5000000', minAmountOut: '1500000000000000' }
  };
  const DEPOSIT: Hex = `0x${'d0'.repeat(20)}`;
  const VALUE = 50_000_000_000_000_000n;
  const BRIDGE_NOTE: JobNote = {
    kind: 'bridge',
    operator: OPERATOR,
    detail: { toChainId: 137, amountIn: VALUE.toString(), minAmountOut: '1000000000000000000', depositAddress: DEPOSIT }
  };
  const BRIDGE_JOB: Partial<SubmitJob> = {
    id: idOf('b1'),
    evmAddress: DEPOSIT,
    data: '0x',
    gas: 25_200n,
    value: VALUE,
    note: BRIDGE_NOTE
  };

  it('replaces the fee, then cancels an approve at its nonce, and keeps its note in the history', async () => {
    const world = new World();
    await world.submit({ id: idOf('a1'), evmAddress: TOKEN, data: APPROVE_DATA, note: APPROVE_NOTE });
    expect(world.page().pending).toEqual([expect.objectContaining({ ...APPROVE_NOTE, evmAddress: TOKEN })]);
    expect(parseTransaction(world.sentAt(0))).toMatchObject({ to: TOKEN, data: APPROVE_DATA, nonce: 5 });

    // A fee replacement signs the same call to the token at the same nonce.
    await world.fire(ESCALATE_AFTER_MS);
    const replacement = parseTransaction(world.sentAt(1));
    expect(replacement).toMatchObject({ type: 'eip1559', to: TOKEN, data: APPROVE_DATA, nonce: 5, gas: 240_000n });
    expect(replacement.value ?? 0n).toBe(0n);
    expect(replacement.maxFeePerGas).toBeGreaterThan(2_100_000_000n);

    world.db.run('UPDATE inflight SET deadline = ?', DEADLINE);
    world.now = DEADLINE * 1000 + CANCEL_AFTER_DEADLINE_MS + 1;
    await world.fire();
    const cancel = world.sentAt(2);
    expect(parseTransaction(cancel)).toMatchObject({ to: TEST_EXECUTOR, nonce: 5, gas: CANCEL_GAS });

    world.mine(keccak256(cancel), 'success', { gasUsed: 21_000n, feeWei: 50_000_000_000_000n });
    await world.fire(TICK_INTERVAL_MS);
    expect(world.page()).toMatchObject({
      pending: [],
      rows: [
        {
          ...APPROVE_NOTE,
          id: idOf('a1'),
          state: 'expired',
          evmAddress: TOKEN,
          txHash: keccak256(cancel),
          attempts: 3,
          feeWei: '50000000000000',
          charge: null
        }
      ]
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
    await world.submit();
    const swap = await world.submit({ id: idOf('a1'), evmAddress: ROUTER, note: SWAP_NOTE });
    await expect(world.sender.submit(job({ id: idOf('a2'), evmAddress: ROUTER, note: SWAP_NOTE }))).resolves.toEqual({
      status: 'busy',
      id: idOf('a1')
    });
    // Both rows have the same creation time: the higher nonce is the newer one.
    expect(world.page().pending.map(row => [row.kind, row.nonce])).toEqual([
      ['swap', 6],
      ['relay', 5]
    ]);

    world.mine(swap, 'success');
    await world.fire();
    expect(world.page().rows).toEqual([
      expect.objectContaining({ ...SWAP_NOTE, state: 'succeeded', evmAddress: ROUTER })
    ]);
    expect(world.sender.stats()).toMatchObject({
      pending: 1,
      relays: { succeeded: 0, reverted: 0, expired: 0 },
      rebalances: { succeeded: 1, reverted: 0, expired: 0 }
    });
  });

  it('signs the value of a bridge and reads the row back as `bridge` from pending and from history', async () => {
    const world = new World();
    const hash = await world.submit(BRIDGE_JOB);
    const signed = parseTransaction(world.sentAt(0));
    expect(signed.value).toBe(VALUE);
    expect(signed.to?.toLowerCase()).toBe(DEPOSIT);
    expect(signed.data ?? '0x').toBe('0x');
    expect(world.page().pending).toEqual([expect.objectContaining({ ...BRIDGE_NOTE, evmAddress: DEPOSIT })]);
    // The storage keeps a bridge as `swap`: the deployed tables accept no other kind.
    expect(world.db.run('SELECT kind FROM job_notes')).toEqual([{ kind: 'swap' }]);

    world.mine(hash, 'success');
    await world.fire();
    expect(world.page().rows).toEqual([expect.objectContaining({ ...BRIDGE_NOTE, state: 'succeeded' })]);
    expect(world.db.run('SELECT kind FROM history')).toEqual([{ kind: 'swap' }]);
    expect(world.sender.stats()).toMatchObject({
      relays: { succeeded: 0, reverted: 0, expired: 0 },
      rebalances: { succeeded: 1, reverted: 0, expired: 0 }
    });
  });

  it('keeps the value in a fee replacement', async () => {
    const world = new World();
    await world.submit(BRIDGE_JOB);
    await world.fire(ESCALATE_AFTER_MS);
    expect(world.simulated).toEqual([expect.objectContaining({ from: TEST_EXECUTOR, value: VALUE })]);
    expect(parseTransaction(world.sentAt(1))).toMatchObject({ value: VALUE, nonce: 5, maxFeePerGas: 4_100_000_000n });
    expect(world.page().pending.map(row => row.attempts)).toEqual([2]);
  });

  it('cancels a late bridge that reverts in two simulations, and the cancel carries no value', async () => {
    const world = new World();
    await world.submit(BRIDGE_JOB);
    world.simulation = 'reverts';
    await world.fire(REPLACE_AFTER_MS);
    // The first revert sends the same bytes again.
    expect(world.sentAt(1)).toBe(world.sentAt(0));
    await world.fire(TICK_INTERVAL_MS);
    const cancel = world.sentAt(2);
    expect(parseTransaction(cancel)).toMatchObject({ to: TEST_EXECUTOR, nonce: 5, gas: CANCEL_GAS });
    expect(parseTransaction(cancel).value ?? 0n).toBe(0n);

    world.mine(keccak256(cancel), 'success');
    await world.fire(TICK_INTERVAL_MS);
    expect(world.page().rows).toEqual([expect.objectContaining({ kind: 'bridge', state: 'expired' })]);
  });

  it('refuses a value on a relay and on a rebalance, before it signs or stores anything', async () => {
    const world = new World();
    const refusal = 'Only a gas bridge job can carry value.';
    await expect(world.sender.submit(job({ value: 1n }))).rejects.toThrow(refusal);
    await expect(world.sender.submit(job({ evmAddress: ROUTER, note: SWAP_NOTE, value: 1n }))).rejects.toThrow(refusal);
    await expect(world.sender.submit(job({ value: -1n }))).rejects.toBeInstanceOf(RangeError);
    expect(world.sent).toEqual([]);
    expect(world.db.run('SELECT id FROM inflight')).toEqual([]);
    // A value of 0 is a relay as before.
    await expect(world.submit({ value: 0n })).resolves.toMatch(/^0x/);
  });

  it('does not sign a row again whose bytes carry a value when its note is not a bridge', async () => {
    const world = new World();
    await world.submit(BRIDGE_JOB);
    world.db.run('UPDATE job_notes SET detail = ?', JSON.stringify(SWAP_NOTE.detail));
    // At this age, a row that decodes gets a new signature with higher fees.
    await world.fire(ESCALATE_AFTER_MS);
    // The decode refuses the bytes, so the tick simulates nothing and sends the stored bytes again.
    expect(world.simulated).toEqual([]);
    expect(world.sentAt(1)).toBe(world.sentAt(0));
    expect(world.page().pending.map(row => row.attempts)).toEqual([1]);
  });
});
