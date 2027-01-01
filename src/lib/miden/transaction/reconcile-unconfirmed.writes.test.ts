// Real Dexie: every write here is a guarded modify or a rw transaction, so stubbing the store would test nothing.
import { NoteScript, NoteType, TransactionRequest } from '@miden-sdk/miden-sdk/lazy';

import * as Repo from 'lib/miden/repo';
import { NoteTypeEnum } from 'lib/miden/types';
import { snapshotSpentElsewhereActor } from 'lib/telemetry/crash-diagnostics';

import { SEPOLIA_NEVER_COMMITTED_ERROR, TRANSACTION_NEVER_COMMITTED_ERROR } from './constants';
import { RowJudgement } from './reconcile-judge';
import { AccountState, NodeReads, RPC_READ_TIMEOUT_MS } from './reconcile-reads';
import {
  applyEntryWrites,
  checkEvidenceForRetry,
  flushSpentElsewhereReports,
  judgeAndWrite
} from './reconcile-unconfirmed';
import { INoteDeliveryState, ISubmitEvidence, ITransaction, ITransactionStatus } from '../db/types';

let mockCanonicalWalletAccountId: ((id: string) => string) | undefined;
const mockRetireWasmClientForUnheldTrap = jest.fn();

jest.mock('../sdk/helpers', () => {
  const actual = jest.requireActual('../sdk/helpers');
  return {
    ...actual,
    sameWalletAccountId: (a: string, b: string) => a.split('_')[0] === b.split('_')[0],
    canonicalWalletAccountId: (id: string) =>
      mockCanonicalWalletAccountId ? mockCanonicalWalletAccountId(id) : actual.canonicalWalletAccountId(id)
  };
});
jest.mock('../sdk/miden-client', () => {
  const actual = jest.requireActual('../sdk/miden-client');
  return {
    ...actual,
    retireWasmClientForUnheldTrap: (...args: unknown[]) => mockRetireWasmClientForUnheldTrap(...args)
  };
});
jest.mock('lib/telemetry/report-operation', () => ({ reportOperation: jest.fn() }));
jest.mock('lib/telemetry/transaction-failure', () => ({
  reportTransactionFailure: jest.fn(),
  submitRejectedNodeError: jest.requireActual('lib/telemetry/transaction-failure').submitRejectedNodeError
}));

const NOW = Math.floor(Date.now() / 1000);
const hex = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const HEADER = hex(1);
const INITIAL = hex(10);
const FINAL = hex(11);
const OTHER = hex(12);
const NOTE = hex(20);

/** Fake reads; `during` runs once, inside the note read, to model a writer outside the lock. */
const node = (
  tip: AccountState,
  options: { notes?: Record<string, number>; during?: () => Promise<void>; headerAfter?: string } = {}
): NodeReads => {
  let headerReads = 0;
  let ran = false;
  return {
    blockCommitment: async () => {
      headerReads += 1;
      return options.headerAfter !== undefined && headerReads > 2 ? options.headerAfter : HEADER;
    },
    account: async () => ({ ok: true, state: tip }),
    noteInclusions: async ids => {
      if (!ran && options.during) {
        ran = true;
        await options.during();
      }
      const found = new Map<string, number>();
      for (const id of ids) {
        const block = options.notes?.[id];
        if (block !== undefined) found.set(id, block);
      }
      return found;
    },
    nullifierHeight: async () => null
  };
};

const entry = (overrides: Partial<ISubmitEvidence> = {}): ISubmitEvidence => ({
  attemptId: 'a1',
  capturedAt: NOW - 60,
  source: 'stage',
  transactionId: hex(2),
  initialCommitment: INITIAL,
  finalCommitment: FINAL,
  initialNonce: '5',
  outputNoteIds: [NOTE],
  nullifiers: [],
  refBlock: 100,
  refBlockCommitment: HEADER,
  expirationBlock: 700,
  ...overrides
});

const unconfirmed = (overrides: Partial<ITransaction> = {}): ITransaction => ({
  id: 'tx-1',
  type: 'send',
  accountId: 'mtst1acct_s',
  status: ITransactionStatus.Unconfirmed,
  initiatedAt: NOW - 120,
  completedAt: NOW - 100,
  error: 'sdk said no definite outcome',
  mayHaveSubmitted: true,
  noteType: NoteTypeEnum.Public,
  displayIcon: 'SEND',
  submitEvidence: [entry()],
  ...overrides
});

const context = (reads: NodeReads) => ({ node: reads, nowSec: NOW, cadenceMs: 3_000 });
const read = (id = 'tx-1') => Repo.transactions.where({ id }).first();
const UNDELIVERED_SEND = 'Sent - the private note could not be delivered';

beforeEach(async () => {
  jest.clearAllMocks();
  await Repo.transactions.clear();
});

describe('the landed write (#1081)', () => {
  it('completes the row with the landed fields, binds the id, keeps completedAt and reports completed', async () => {
    await Repo.transactions.put(unconfirmed());
    const outcome = await judgeAndWrite(
      'tx-1',
      context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } }))
    );
    expect(outcome.kind).toBe('landed');
    const row = await read();
    expect(row).toMatchObject({
      status: ITransactionStatus.Completed,
      transactionId: hex(2),
      completedAt: NOW - 100,
      displayMessage: 'Sent'
    });
    expect(row?.error).toBeUndefined();
    const { reportOperation } = jest.requireMock('lib/telemetry/report-operation');
    expect(reportOperation).toHaveBeenCalledWith({ operation: expect.any(String), result: 'completed' });
  });

  // The landed write has no result to read a fee or outputs from: the burn keeps the identity its poll reads, and
  // nothing else is invented for it.
  it('completes a USDCx burn that landed with its burn identity intact and no fee or outputs', async () => {
    const usdcxBurn = { noteId: NOTE, destinationDomain: 26, phase: 'pending' };
    const extraInputs = { provider: 'usdcx', destinationAddress: '0xkey', destinationNetwork: 5042002, usdcxBurn };
    await Repo.transactions.put(unconfirmed({ type: 'bridged-send', displayIcon: 'SEND', extraInputs }));

    const outcome = await judgeAndWrite(
      'tx-1',
      context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } }))
    );

    expect(outcome.kind).toBe('landed');
    const row = await read();
    expect(row).toMatchObject({
      status: ITransactionStatus.Completed,
      displayMessage: 'Bridged to EVM',
      transactionId: hex(2),
      extraInputs
    });
    expect(row?.feeAmount).toBeUndefined();
    expect(row?.resultBytes).toBeUndefined();
    expect(row?.resultReleasedAt).toBeUndefined();
  });

  it.each<[ITransaction['type'], ITransaction['displayIcon']]>([
    ['send', 'SEND'],
    ['swap', 'SWAP'],
    ['execute', 'DEFAULT']
  ])('a Failed %s that landed stops drawing as failed: it takes its type`s icon', async (type, icon) => {
    await Repo.transactions.put(unconfirmed({ type, status: ITransactionStatus.Failed, displayIcon: 'FAILED' }));
    await judgeAndWrite('tx-1', context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } })));
    expect(await read()).toMatchObject({ status: ITransactionStatus.Completed, displayIcon: icon });
  });

  it.each([ITransactionStatus.Unconfirmed, ITransactionStatus.Failed])(
    'the landed write opens the order a swap`s landed failure decided (status %s)',
    async status => {
      const extraInputs = {
        requestedFaucetId: 'faucet-req',
        requestedAmount: 9n,
        expirySeconds: 100,
        landedOrder: { orderId: '42', expiresAt: 1100, noteId: NOTE }
      };
      await Repo.transactions.put(unconfirmed({ type: 'swap', status, displayIcon: 'SWAP', extraInputs }));

      await judgeAndWrite('tx-1', context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } })));

      const row = await read();
      expect(row?.status).toBe(ITransactionStatus.Completed);
      expect(row?.extraInputs).toEqual({
        requestedFaucetId: 'faucet-req',
        requestedAmount: 9n,
        expirySeconds: 100,
        orderId: 42n,
        expiresAt: 1100
      });
      expect(row?.outputNoteIds).toEqual([NOTE]);
    }
  );

  it.each([ITransactionStatus.Unconfirmed, ITransactionStatus.Failed])(
    'the landed write of a swap that decided no order writes no expiry (status %s)',
    async status => {
      const extraInputs = { requestedFaucetId: 'faucet-req', requestedAmount: 9n, expirySeconds: 100 };
      await Repo.transactions.put(unconfirmed({ type: 'swap', status, displayIcon: 'SWAP', extraInputs }));

      await judgeAndWrite('tx-1', context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } })));

      const row = await read();
      expect(row?.status).toBe(ITransactionStatus.Completed);
      expect(row?.extraInputs).toEqual(extraInputs);
      expect(row?.outputNoteIds).toBeUndefined();
    }
  );

  // A single-key swap saves no request: its leaf named the order on the stamp of the attempt that landed.
  it('the landed write of a swap with no saved request opens the order its landed attempt recorded', async () => {
    const extraInputs = { requestedFaucetId: 'faucet-req', requestedAmount: 9n, expirySeconds: 100 };
    await Repo.transactions.put(
      unconfirmed({
        type: 'swap',
        displayIcon: 'SWAP',
        extraInputs,
        submitEvidence: [entry({ orderId: '42', orderNoteId: NOTE })]
      })
    );

    await judgeAndWrite('tx-1', context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } })));

    const row = await read();
    expect(row?.status).toBe(ITransactionStatus.Completed);
    expect(row?.extraInputs).toEqual({ ...extraInputs, orderId: 42n, expiresAt: NOW - 100 + 100 });
    expect(row?.outputNoteIds).toEqual([NOTE]);
  });

  it('the landed write of a swap opens no order another attempt recorded', async () => {
    const extraInputs = { requestedFaucetId: 'faucet-req', requestedAmount: 9n, expirySeconds: 100 };
    const OTHER_NOTE = hex(21);
    await Repo.transactions.put(
      unconfirmed({
        type: 'swap',
        displayIcon: 'SWAP',
        extraInputs,
        submitEvidence: [
          entry(),
          entry({
            attemptId: 'a2',
            transactionId: hex(3),
            outputNoteIds: [OTHER_NOTE],
            orderId: '7',
            orderNoteId: OTHER_NOTE
          })
        ]
      })
    );

    await judgeAndWrite('tx-1', context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } })));

    const row = await read();
    expect(row?.status).toBe(ITransactionStatus.Completed);
    expect(row?.extraInputs).toEqual(extraInputs);
    expect(row?.outputNoteIds).toBeUndefined();
  });

  it('the landed write of a swap that holds no order opens the one its saved request names', async () => {
    const savedNote = {
      id: () => ({ toString: () => NOTE }),
      metadata: () => ({ noteType: () => NoteType.Public }),
      recipient: () => ({
        script: () => ({ root: () => NoteScript.pswap().root() }),
        serialNum: () => ({ toFelts: () => [{ asInt: () => 0n }, { asInt: () => 42n }] })
      })
    };
    const deserialize = jest.mocked(TransactionRequest.deserialize);
    const decodes = deserialize.mock.calls.length;
    deserialize.mockImplementation(
      () => ({ expectedOutputOwnNotes: () => [savedNote] }) as unknown as ReturnType<typeof deserialize>
    );
    const extraInputs = { requestedFaucetId: 'faucet-req', requestedAmount: 9n, expirySeconds: 100 };
    await Repo.transactions.put(
      unconfirmed({ type: 'swap', displayIcon: 'SWAP', extraInputs, requestBytes: new Uint8Array([7, 7, 7]) })
    );

    try {
      await judgeAndWrite('tx-1', context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } })));
    } finally {
      deserialize.mockImplementation(
        () => ({ expectedOutputOwnNotes: () => [] }) as unknown as ReturnType<typeof deserialize>
      );
    }
    expect(deserialize.mock.calls.length).toBeGreaterThan(decodes);

    const row = await read();
    expect(row?.status).toBe(ITransactionStatus.Completed);
    expect(row?.extraInputs).toEqual({ ...extraInputs, orderId: 42n, expiresAt: NOW - 100 + 100 });
    expect(row?.outputNoteIds).toEqual([NOTE]);
  });

  it('the landed write of a swap whose saved request recorded its order opens it with no decode', async () => {
    const deserialize = jest.mocked(TransactionRequest.deserialize);
    const decodes = deserialize.mock.calls.length;
    const extraInputs = {
      requestedFaucetId: 'faucet-req',
      requestedAmount: 9n,
      expirySeconds: 100,
      requestOrder: { orderId: '42', noteId: NOTE }
    };
    await Repo.transactions.put(
      unconfirmed({ type: 'swap', displayIcon: 'SWAP', extraInputs, requestBytes: new Uint8Array([7, 7, 7]) })
    );

    await judgeAndWrite('tx-1', context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } })));

    expect(deserialize.mock.calls.length).toBe(decodes);
    const row = await read();
    expect(row?.status).toBe(ITransactionStatus.Completed);
    expect(row?.extraInputs).toEqual({ ...extraInputs, orderId: 42n, expiresAt: NOW - 100 + 100 });
    expect(row?.outputNoteIds).toEqual([NOTE]);
  });

  it('a header that moves while a swap landing decodes its saved request voids the landing', async () => {
    const savedNote = {
      id: () => ({ toString: () => NOTE }),
      metadata: () => ({ noteType: () => NoteType.Public }),
      recipient: () => ({
        script: () => ({ root: () => NoteScript.pswap().root() }),
        serialNum: () => ({ toFelts: () => [{ asInt: () => 0n }, { asInt: () => 42n }] })
      })
    };
    let header = HEADER;
    const deserialize = jest.mocked(TransactionRequest.deserialize);
    deserialize.mockImplementation(() => {
      header = OTHER;
      return { expectedOutputOwnNotes: () => [savedNote] } as unknown as ReturnType<typeof deserialize>;
    });
    const reads: NodeReads = {
      ...node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } }),
      blockCommitment: async () => header
    };
    const extraInputs = { requestedFaucetId: 'faucet-req', requestedAmount: 9n, expirySeconds: 100 };
    await Repo.transactions.put(
      unconfirmed({ type: 'swap', displayIcon: 'SWAP', extraInputs, requestBytes: new Uint8Array([7, 7, 7]) })
    );

    let outcome: Awaited<ReturnType<typeof judgeAndWrite>>;
    try {
      outcome = await judgeAndWrite('tx-1', context(reads));
    } finally {
      deserialize.mockImplementation(
        () => ({ expectedOutputOwnNotes: () => [] }) as unknown as ReturnType<typeof deserialize>
      );
    }

    expect(deserialize).toHaveBeenCalled();
    expect(outcome.kind).toBe('landing-pending');
    const row = await read();
    expect(row?.status).toBe(ITransactionStatus.Unconfirmed);
    expect(row?.extraInputs.orderId).toBeUndefined();
    expect(row?.transactionId).toBeUndefined();
  });

  it('marks a private send undelivered', async () => {
    await Repo.transactions.put(unconfirmed({ noteType: NoteTypeEnum.Private }));
    await judgeAndWrite('tx-1', context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } })));
    expect((await read())?.noteDelivery).toBe('undelivered');
  });

  // A cancelled private send's pipeline runs on and relays its note, and the terminal guard keeps the row Failed:
  // what the relay recorded is its own outcome and survives the landing, exactly as Retry's landed path keeps it.
  it.each<[INoteDeliveryState | undefined, INoteDeliveryState, string]>([
    [undefined, 'undelivered', UNDELIVERED_SEND],
    ['undelivered', 'undelivered', UNDELIVERED_SEND],
    ['relayed', 'relayed', 'Sent'],
    ['pending', 'pending', 'Sent'],
    ['confirmed', 'confirmed', 'Sent']
  ])('a landed private send recorded as %s ends %s', async (recorded, delivery, label) => {
    await Repo.transactions.put(
      unconfirmed({ status: ITransactionStatus.Failed, noteType: NoteTypeEnum.Private, noteDelivery: recorded })
    );
    await judgeAndWrite('tx-1', context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 } })));
    expect(await read()).toMatchObject({
      status: ITransactionStatus.Completed,
      noteDelivery: delivery,
      displayMessage: label
    });
  });

  it('a landing the network check voids just before its write still reads as a landing, and writes nothing', async () => {
    await Repo.transactions.put(unconfirmed());
    const outcome = await judgeAndWrite(
      'tx-1',
      context(node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 }, headerAfter: OTHER }))
    );
    expect(outcome.kind).toBe('landing-pending');
    const row = await read();
    expect(row?.status).toBe(ITransactionStatus.Unconfirmed);
    expect(row?.transactionId).toBeUndefined();
  });

  it('writes nothing when another row of the account gains an entry naming the note meanwhile, and never binds the stale id', async () => {
    await Repo.transactions.put(unconfirmed());
    await Repo.transactions.put(unconfirmed({ id: 'tx-2', status: ITransactionStatus.Failed, submitEvidence: [] }));
    const outcome = await judgeAndWrite(
      'tx-1',
      context(
        node(
          { blockNum: 150, commitment: OTHER },
          {
            notes: { [NOTE]: 140 },
            during: async () => {
              await Repo.transactions.where({ id: 'tx-2' }).modify(row => {
                row.submitEvidence = [entry({ attemptId: 'b', transactionId: hex(9) })];
              });
            }
          }
        )
      )
    );
    expect(outcome.kind).not.toBe('landed');
    expect((await read())?.status).toBe(ITransactionStatus.Unconfirmed);
    expect((await read())?.transactionId).toBeUndefined();
  });

  it('a sibling that turns live before the write voids it, and the landing record survives for the next pass', async () => {
    const consume = unconfirmed({
      type: 'consume',
      submitEvidence: [entry({ outputNoteIds: [], nullifiers: [hex(30)] })]
    });
    await Repo.transactions.put(consume);
    await Repo.transactions.put(unconfirmed({ id: 'tx-2', status: ITransactionStatus.Failed, submitEvidence: [] }));
    const reads: NodeReads = {
      ...node({ blockNum: 160, commitment: OTHER }),
      nullifierHeight: async () => 150,
      account: async (_id, atBlock) => {
        if (atBlock === 150) {
          await Repo.transactions.where({ id: 'tx-2' }).modify(row => {
            row.status = ITransactionStatus.Queued;
          });
          return { ok: true, state: { blockNum: 150, commitment: FINAL } };
        }
        return { ok: true, state: { blockNum: 160, commitment: OTHER } };
      }
    };
    const outcome = await judgeAndWrite('tx-1', context(reads));
    expect(outcome.kind).toBe('landing-pending');
    expect((await read())?.submitEvidence?.[0]).toMatchObject({ landingSeenAtBlock: 150, landingSeenBy: 3 });
  });

  describe('a note landing, re-checked against siblings that turn live before the write', () => {
    // Neither sibling changes its entries, so only the deferral's note branch can tell the two apart.
    const siblingTurnsLive = async (type: ITransaction['type']): Promise<NodeReads> => {
      await Repo.transactions.put(
        unconfirmed({ id: 'tx-2', type, status: ITransactionStatus.Failed, attemptId: 'sibling', submitEvidence: [] })
      );
      return node(
        { blockNum: 150, commitment: OTHER },
        {
          notes: { [NOTE]: 140 },
          during: async () => {
            await Repo.transactions.where({ id: 'tx-2' }).modify(row => {
              row.status = ITransactionStatus.GeneratingTransaction;
            });
          }
        }
      );
    };

    it('an execute whose output list is still unknown could have made the note: nothing is written, the record stays', async () => {
      await Repo.transactions.put(unconfirmed());
      const reads = await siblingTurnsLive('execute');
      const outcome = await judgeAndWrite('tx-1', context(reads));
      expect(outcome.kind).toBe('landing-pending');
      const row = await read();
      expect(row?.status).toBe(ITransactionStatus.Unconfirmed);
      expect(row?.transactionId).toBeUndefined();
      expect(row?.submitEvidence?.[0]).toMatchObject({ landingSeenAtBlock: 140, landingSeenBy: 2 });
    });

    it('a send cannot have made it, so the landing is written', async () => {
      await Repo.transactions.put(unconfirmed());
      const reads = await siblingTurnsLive('send');
      const outcome = await judgeAndWrite('tx-1', context(reads));
      expect(outcome.kind).toBe('landed');
      expect(await read()).toMatchObject({ status: ITransactionStatus.Completed, transactionId: hex(2) });
    });
  });

  // A landing that binds no attempt owes a private list, or a swap order, only when every attempt that can have
  // produced it reads the same one.
  describe('an unbound landing owes only what every compatible attempt agrees on', () => {
    const RECIPIENT = 'mtst1recip';
    const NULLIFIER = hex(30);
    const THE_NOTE = 'Executed - the private note could not be delivered';
    const A_NOTE = 'Executed - a private note could not be delivered';
    const bare = (overrides: Partial<ISubmitEvidence> = {}): ISubmitEvidence =>
      entry({ outputNoteIds: [], nullifiers: [], fromExecute: true, privateOutputNoteIds: [], ...overrides });
    const executeRow = (first: Partial<ISubmitEvidence>, second: Partial<ISubmitEvidence>) =>
      unconfirmed({
        type: 'execute',
        displayIcon: 'DEFAULT',
        secondaryAccountId: RECIPIENT,
        submitEvidence: [bare(first), bare({ attemptId: 'a2', transactionId: hex(3), ...second })]
      });
    const atFinal = (notes?: Record<string, number>) =>
      context(node({ blockNum: 150, commitment: FINAL, nonce: '6' }, notes === undefined ? {} : { notes }));
    const withNullifier = (notes?: Record<string, number>): NodeReads => ({
      ...node({ blockNum: 160, commitment: FINAL, nonce: '6' }, notes === undefined ? {} : { notes }),
      nullifierHeight: async () => 150
    });

    // The note on chain is the second attempt's, and the judge's first landed entry is the note-less one.
    it('a commitment landing whose attempts disagree on private notes is not labelled clean', async () => {
      await Repo.transactions.put(executeRow({}, { outputNoteIds: [NOTE], privateOutputNoteIds: [NOTE] }));

      expect((await judgeAndWrite('tx-1', atFinal({ [NOTE]: 140 }))).kind).toBe('landed');

      const row = await read();
      expect(row?.displayMessage).toBe(THE_NOTE);
      expect(row?.relayNoteIds).toBeUndefined();
      expect(row?.noteDelivery).toBe('undelivered');
      expect(row?.transactionId).toBeUndefined();
    });

    it('both attempts agree on [] and the row stays Executed with no relayNoteIds', async () => {
      await Repo.transactions.put(executeRow({}, { outputNoteIds: [], privateOutputNoteIds: [] }));

      expect((await judgeAndWrite('tx-1', atFinal())).kind).toBe('landed');

      const row = await read();
      expect(row?.displayMessage).toBe('Executed');
      expect(row?.relayNoteIds).toBeUndefined();
      expect(row?.noteDelivery).toBeUndefined();
    });

    // A row 1 attempt recorded no output note, so the only list it can share is empty. Both attempts here record the
    // note and the nullifier; the proof matches both and binds neither, and the shared private list is what is owed.
    it('both attempts agree on [NOTE]', async () => {
      const noted = { outputNoteIds: [NOTE], nullifiers: [NULLIFIER], privateOutputNoteIds: [NOTE] };
      await Repo.transactions.put(executeRow(noted, noted));

      expect((await judgeAndWrite('tx-1', context(withNullifier()))).kind).toBe('landed');

      expect(await read()).toMatchObject({
        noteDelivery: 'undelivered',
        relayNoteIds: [NOTE],
        relayRecipientId: RECIPIENT,
        displayMessage: A_NOTE
      });
      expect((await read())?.transactionId).toBeUndefined();
    });

    it('a second attempt whose finalCommitment differs does not block the clean Executed label', async () => {
      await Repo.transactions.put(
        executeRow({}, { outputNoteIds: [NOTE], privateOutputNoteIds: [NOTE], finalCommitment: OTHER })
      );

      expect((await judgeAndWrite('tx-1', atFinal({ [NOTE]: 140 }))).kind).toBe('landed');

      const row = await read();
      expect(row?.displayMessage).toBe('Executed');
      expect(row?.relayNoteIds).toBeUndefined();
      expect(row?.noteDelivery).toBeUndefined();
    });

    it('a second attempt this pass judges never-committed does not block the clean Executed label', async () => {
      await Repo.transactions.put(executeRow({}, { outputNoteIds: [NOTE], privateOutputNoteIds: [NOTE] }));
      const reads: NodeReads = {
        ...node({ blockNum: 720, commitment: FINAL, nonce: '6' }),
        account: async (_id, atBlock) => ({
          ok: true,
          state:
            atBlock === 700 ? { blockNum: 700, commitment: INITIAL } : { blockNum: 720, commitment: FINAL, nonce: '6' }
        })
      };

      expect((await judgeAndWrite('tx-1', context(reads))).kind).toBe('landed');

      const row = await read();
      expect(row?.displayMessage).toBe('Executed');
      expect(row?.relayNoteIds).toBeUndefined();
      expect(row?.noteDelivery).toBeUndefined();
    });

    it('a nullifier landing whose attempts disagree on private notes is not labelled clean', async () => {
      await Repo.transactions.put(
        executeRow(
          { nullifiers: [NULLIFIER] },
          { outputNoteIds: [NOTE], nullifiers: [NULLIFIER], privateOutputNoteIds: [NOTE] }
        )
      );

      expect((await judgeAndWrite('tx-1', context(withNullifier({ [NOTE]: 140 })))).kind).toBe('landed');

      const row = await read();
      expect(row?.displayMessage).toBe(THE_NOTE);
      expect(row?.relayNoteIds).toBeUndefined();
      expect(row?.transactionId).toBeUndefined();
    });

    // Attempt a2 is a Guardian pin whose replayed stamp never arrived: it may be the attempt that landed, and it read
    // nothing of what it owes. An id-less stamp the leaf wrote itself is a hold's that was no longer current, which
    // never submits.
    const pinnedBeside = (first: Partial<ISubmitEvidence>, source: 'pin' | 'stage') =>
      unconfirmed({
        type: 'execute',
        displayIcon: 'DEFAULT',
        secondaryAccountId: RECIPIENT,
        submitEvidence: [bare(first), { attemptId: 'a2', capturedAt: NOW - 30, source, fromExecute: true }]
      });
    const LANDINGS: [string, Partial<ISubmitEvidence>, () => NodeReads][] = [
      ['commitment', {}, () => atFinal().node],
      ['note', { outputNoteIds: [NOTE] }, () => atFinal({ [NOTE]: 140 }).node],
      ['nullifier', { nullifiers: [NULLIFIER] }, () => withNullifier()]
    ];

    it.each(LANDINGS)(
      'a %s landing beside a pinned attempt whose stamp never arrived is not labelled clean',
      async (_kind, first, reads) => {
        await Repo.transactions.put(pinnedBeside(first, 'pin'));

        expect((await judgeAndWrite('tx-1', context(reads()))).kind).toBe('landed');

        const row = await read();
        expect(row?.displayMessage).toBe(THE_NOTE);
        expect(row?.noteDelivery).toBe('undelivered');
        expect(row?.relayNoteIds).toBeUndefined();
        expect(row?.transactionId).toBeUndefined();
      }
    );

    it.each(LANDINGS)(
      'a %s landing beside an id-less stamp of a hold no longer current keeps the clean Executed label',
      async (_kind, first, reads) => {
        await Repo.transactions.put(pinnedBeside(first, 'stage'));

        expect((await judgeAndWrite('tx-1', context(reads()))).kind).toBe('landed');

        const row = await read();
        expect(row?.displayMessage).toBe('Executed');
        expect(row?.noteDelivery).toBeUndefined();
        expect(row?.relayNoteIds).toBeUndefined();
      }
    );

    const swapRow = (secondOrder: { orderId: string; orderNoteId: string }, same: boolean) => {
      const extraInputs = { requestedFaucetId: 'faucet-req', requestedAmount: 9n, expirySeconds: 100 };
      const order = { orderId: '42', orderNoteId: NOTE };
      return unconfirmed({
        type: 'swap',
        displayIcon: 'SWAP',
        extraInputs,
        submitEvidence: [
          entry({ outputNoteIds: [], nullifiers: [], ...order }),
          entry({
            attemptId: 'a2',
            transactionId: hex(3),
            outputNoteIds: [],
            nullifiers: [],
            ...(same ? order : secondOrder)
          })
        ]
      });
    };

    it('a single-key swap landed by an unbound commitment proof opens no order when its attempts stamped different ones', async () => {
      await Repo.transactions.put(swapRow({ orderId: '7', orderNoteId: hex(21) }, false));

      expect((await judgeAndWrite('tx-1', atFinal())).kind).toBe('landed');

      const row = await read();
      expect(row?.extraInputs).toEqual({ requestedFaucetId: 'faucet-req', requestedAmount: 9n, expirySeconds: 100 });
      expect(row?.outputNoteIds).toBeUndefined();
    });

    it('a single-key swap landed by an unbound commitment proof opens no order when one attempt stamped none', async () => {
      // The silent attempt is the one the judge takes as the landing, so only the other attempt names an order.
      const row = swapRow({ orderId: '42', orderNoteId: NOTE }, true);
      const [landing, other] = row.submitEvidence ?? [];
      const { orderId: _orderId, orderNoteId: _orderNoteId, ...silent } = landing!;
      await Repo.transactions.put({ ...row, submitEvidence: [silent, other!] });

      expect((await judgeAndWrite('tx-1', atFinal())).kind).toBe('landed');

      const stored = await read();
      expect(stored?.extraInputs).toEqual({ requestedFaucetId: 'faucet-req', requestedAmount: 9n, expirySeconds: 100 });
      expect(stored?.outputNoteIds).toBeUndefined();
    });

    it('a single-key swap landed by an unbound commitment proof opens the order its attempts stamped', async () => {
      await Repo.transactions.put(swapRow({ orderId: '42', orderNoteId: NOTE }, true));

      expect((await judgeAndWrite('tx-1', atFinal())).kind).toBe('landed');

      expect((await read())?.extraInputs).toEqual({
        requestedFaucetId: 'faucet-req',
        requestedAmount: 9n,
        expirySeconds: 100,
        orderId: 42n,
        expiresAt: NOW - 100 + 100
      });
      expect((await read())?.outputNoteIds).toEqual([NOTE]);
    });
  });
});

describe('the never-committed write (#1081)', () => {
  it('marks a Failed row safe: the reason, the old reason kept raw, the marker and the verdicts', async () => {
    await Repo.transactions.put(
      unconfirmed({ status: ITransactionStatus.Failed, error: 'old reason', rawError: undefined })
    );
    const outcome = await judgeAndWrite('tx-1', context(node({ blockNum: 750, commitment: INITIAL })));
    expect(outcome.kind).toBe('never-committed');
    const row = await read();
    expect(row).toMatchObject({
      status: ITransactionStatus.Failed,
      error: TRANSACTION_NEVER_COMMITTED_ERROR,
      rawError: 'old reason',
      displayMessage: 'Failed',
      displayIcon: 'FAILED',
      neverCommittedAt: NOW
    });
    expect(row?.submitEvidence?.[0]).toMatchObject({ verdict: 'never-committed', initialSeenAtBlock: 750 });
    expect(jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure).toHaveBeenCalledWith(
      expect.objectContaining({ point: 'node_verdict', reason: 'never_committed', alreadyReported: true })
    );
  });

  it('moves an Unconfirmed row to Failed and reports the definitive verdict once', async () => {
    const priorError = 'failed to execute transaction: failed to fetch transaction inputs from the data store';
    await Repo.transactions.put(
      unconfirmed({
        attemptId: 'a1',
        rawError: priorError,
        stageTimestamps: { executing: 1_000, submitting: 10_000 }
      })
    );
    await judgeAndWrite('tx-1', context(node({ blockNum: 750, commitment: INITIAL })));
    expect((await read())?.status).toBe(ITransactionStatus.Failed);
    expect(jest.requireMock('lib/telemetry/report-operation').reportOperation).not.toHaveBeenCalled();
    const report = jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure;
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({
      point: 'node_verdict',
      type: 'send',
      stage: undefined,
      delegateTransaction: undefined,
      diagnostics: undefined,
      reason: 'never_committed',
      neverCommittedRule: 'expired',
      alreadyReported: false,
      priorError,
      proofWaitBlocks: 3,
      expiryWindowBlocks: 600,
      submitApproachHidden: 'not_measured',
      proofWindow: 'over_180_blocks',
      error: TRANSACTION_NEVER_COMMITTED_ERROR
    });
    await judgeAndWrite('tx-1', context(node({ blockNum: 750, commitment: INITIAL })));
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('writes SEPOLIA_NEVER_COMMITTED_ERROR for a Sepolia burn instead of safe-to-retry copy', async () => {
    await Repo.transactions.put(
      unconfirmed({
        type: 'bridged-send',
        extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
      })
    );
    const outcome = await judgeAndWrite('tx-1', context(node({ blockNum: 750, commitment: INITIAL })));
    expect(outcome.kind).toBe('never-committed');
    expect(await read()).toMatchObject({
      status: ITransactionStatus.Failed,
      error: SEPOLIA_NEVER_COMMITTED_ERROR,
      neverCommittedAt: NOW
    });
    expect(jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        point: 'node_verdict',
        reason: 'never_committed',
        error: SEPOLIA_NEVER_COMMITTED_ERROR
      })
    );
  });

  it('reports a never-committed consume row with its stored deferral and fee admission', async () => {
    await Repo.transactions.put(
      unconfirmed({
        type: 'consume',
        consumeEntryPoint: 'auto_consume',
        lastDeferral: 'guardian_rate_limited',
        feeAdmission: 'known_sufficient',
        submitEvidence: [entry({ outputNoteIds: [], nullifiers: [hex(30)] })]
      })
    );

    const outcome = await judgeAndWrite('tx-1', context(node({ blockNum: 750, commitment: INITIAL })));

    expect(outcome.kind).toBe('never-committed');
    expect((await read())?.status).toBe(ITransactionStatus.Failed);
    const report = jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure;
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        point: 'node_verdict',
        type: 'consume',
        entryPoint: 'auto_consume',
        lastDeferral: 'guardian_rate_limited',
        feeAdmission: 'known_sufficient',
        reason: 'never_committed'
      })
    );
  });

  it('reports a legacy never-committed consume row without a deferral or fee admission', async () => {
    await Repo.transactions.put(
      unconfirmed({
        type: 'consume',
        submitEvidence: [entry({ outputNoteIds: [], nullifiers: [hex(30)] })]
      })
    );

    const outcome = await judgeAndWrite('tx-1', context(node({ blockNum: 750, commitment: INITIAL })));

    expect(outcome.kind).toBe('never-committed');
    const row = await read();
    expect(row?.status).toBe(ITransactionStatus.Failed);
    expect(row?.lastDeferral).toBeUndefined();
    expect(row?.feeAdmission).toBeUndefined();
    const report = jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure;
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        point: 'node_verdict',
        type: 'consume',
        lastDeferral: undefined,
        feeAdmission: undefined,
        reason: 'never_committed'
      })
    );
  });

  it('stores the rule that proved an attempt dead beside its verdict, and none beside another result', () => {
    const judgement: RowJudgement = {
      rowId: 'tx-1',
      judgedEntries: [entry(), entry({ attemptId: 'a2' })],
      entries: [
        { attemptId: 'a1', result: 'never-committed', neverCommittedBy: 'spent_elsewhere', readsFailed: false },
        { attemptId: 'a2', result: 'unresolvable', readsFailed: false }
      ],
      allDead: false,
      landingHeld: false
    };
    expect(
      applyEntryWrites([entry(), entry({ attemptId: 'a2' })], judgement).map(written => [
        written.verdict,
        written.neverCommittedBy
      ])
    ).toEqual([
      ['never-committed', 'spent_elsewhere'],
      ['unresolvable', undefined]
    ]);
  });

  it('reports mixed for attempts proved dead by different checks in separate passes', async () => {
    await Repo.transactions.put(
      unconfirmed({ submitEvidence: [entry(), entry({ attemptId: 'a2', expirationBlock: undefined })] })
    );
    expect((await judgeAndWrite('tx-1', context(node({ blockNum: 750, commitment: INITIAL })))).kind).toBe('pending');
    expect((await read())?.submitEvidence?.map(stored => [stored.verdict, stored.neverCommittedBy])).toEqual([
      ['never-committed', 'expired'],
      [undefined, undefined]
    ]);
    const report = jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure;
    expect(report).not.toHaveBeenCalled();

    const outcome = await judgeAndWrite('tx-1', context(node({ blockNum: 760, commitment: OTHER, nonce: '6' })));
    expect(outcome.kind).toBe('never-committed');
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'never_committed', neverCommittedRule: 'mixed' })
    );
  });

  it('does not report an imported backup row as a new failure', async () => {
    await Repo.transactions.put(unconfirmed({ restoredFromBackup: true }));
    await judgeAndWrite('tx-1', context(node({ blockNum: 750, commitment: INITIAL })));
    expect(jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure).not.toHaveBeenCalled();
  });

  it('a late stamp adding an attempt voids it', async () => {
    await Repo.transactions.put(unconfirmed());
    const reads: NodeReads = {
      ...node({ blockNum: 750, commitment: INITIAL }),
      account: async () => {
        await Repo.transactions.where({ id: 'tx-1' }).modify(row => {
          row.submitEvidence = [...(row.submitEvidence ?? []), { attemptId: 'late', capturedAt: NOW, source: 'stage' }];
        });
        return { ok: true, state: { blockNum: 750, commitment: INITIAL } };
      }
    };
    await judgeAndWrite('tx-1', context(reads));
    expect((await read())?.neverCommittedAt).toBeUndefined();
    expect(jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure).not.toHaveBeenCalled();
  });

  it('a header that changes before the write voids it', async () => {
    await Repo.transactions.put(unconfirmed());
    await judgeAndWrite('tx-1', context(node({ blockNum: 750, commitment: INITIAL }, { headerAfter: OTHER })));
    expect((await read())?.neverCommittedAt).toBeUndefined();
    expect((await read())?.submitEvidence?.[0]?.verdict).toBeUndefined();
  });
});

describe('the catch-all write (#1081)', () => {
  it('persists an unresolvable verdict and leaves the stored message alone', async () => {
    await Repo.transactions.put(
      unconfirmed({ submitEvidence: [entry({ expirationBlock: undefined, initialSeenAtBlock: 101 })] })
    );
    const outcome = await judgeAndWrite('tx-1', context(node({ blockNum: 150, commitment: OTHER })));
    expect(outcome.kind).toBe('pending');
    const row = await read();
    expect(row?.submitEvidence?.[0]?.verdict).toBe('unresolvable');
    expect(row?.error).toBe('sdk said no definite outcome');
  });

  it('skips a row that is no longer in the set', async () => {
    await Repo.transactions.put(unconfirmed({ neverCommittedAt: 5 }));
    expect((await judgeAndWrite('tx-1', context(node({ blockNum: 750, commitment: INITIAL })))).kind).toBe('skipped');
  });
});

describe('checkEvidenceForRetry (#1081)', () => {
  it.each<[string, string, AccountState, Record<string, number>]>([
    ['a landed row', 'landed', { blockNum: 150, commitment: OTHER }, { [NOTE]: 140 }],
    ['a dead row', 'proven', { blockNum: 750, commitment: INITIAL }, {}],
    ['an undecided row', 'undecided', { blockNum: 150, commitment: OTHER }, {}]
  ])('%s -> %s', async (_label, kind, tip, notes) => {
    await Repo.transactions.put(unconfirmed());
    const check = await checkEvidenceForRetry(unconfirmed(), { createReads: async () => node(tip, { notes }) });
    expect(check.kind).toBe(kind);
  });

  it('a landing whose write the network check voids -> landing-pending, never undecided', async () => {
    await Repo.transactions.put(unconfirmed());
    const check = await checkEvidenceForRetry(unconfirmed(), {
      createReads: async () =>
        node({ blockNum: 150, commitment: OTHER }, { notes: { [NOTE]: 140 }, headerAfter: OTHER })
    });
    expect(check.kind).toBe('landing-pending');
  });
});

describe('the account that created an execute`s attempt note (#2147)', () => {
  // A dApp's row stores the bare address; the read compares the sender in canonical form.
  const DAPP_ACCOUNT = 'mtst1acct';
  const execute = () =>
    unconfirmed({ type: 'execute', accountId: DAPP_ACCOUNT, submitEvidence: [entry({ fromExecute: true })] });
  /** NOTE on chain as `creator` created it: a read naming another sender gets no answer, as the real read's. */
  const heldBy = (creator: string, overrides: Partial<NodeReads> = {}) => {
    const noteInclusions = jest.fn(
      async (
        ...[, , sender]: Parameters<NodeReads['noteInclusions']>
      ): Promise<ReadonlyMap<string, number> | undefined> =>
        sender === undefined || sender === creator ? new Map([[NOTE, 140]]) : undefined
    );
    const reads: NodeReads = { ...node({ blockNum: 150, commitment: OTHER }), noteInclusions, ...overrides };
    return { reads, noteInclusions };
  };
  type Check = (reads: NodeReads) => Promise<string>;
  const reconciler: Check = async reads => (await judgeAndWrite('tx-1', context(reads))).kind;
  const tapTime: Check = async reads => {
    const row = await read();
    if (row === undefined) throw new Error('the row is missing');
    return (await checkEvidenceForRetry(row, { createReads: async () => reads })).kind;
  };

  it.each<[string, Check, string]>([
    ['the reconciler', reconciler, 'pending'],
    ['the tap-time check', tapTime, 'undecided']
  ])(
    '%s leaves an execute unresolved, not Completed, when the node holds its note only as another account`s',
    async (_label, check, kind) => {
      await Repo.transactions.put(execute());
      const { reads, noteInclusions } = heldBy('mtst1other');
      expect(await check(reads)).toBe(kind);
      const row = await read();
      expect(row?.status).toBe(ITransactionStatus.Unconfirmed);
      expect(row?.transactionId).toBeUndefined();
      expect(row?.neverCommittedAt).toBeUndefined();
      expect(row?.submitEvidence?.[0]?.landingSeenAtBlock).toBeUndefined();
      expect(row?.submitEvidence?.[0]?.verdict).toBeUndefined();
      expect(noteInclusions.mock.calls).toStrictEqual([[[NOTE], RPC_READ_TIMEOUT_MS, DAPP_ACCOUNT]]);
    }
  );

  // X passed with the account at E.initial there: with that note read as absent, the attempt would prove expired.
  const PAST_X: Partial<NodeReads> = {
    account: async (_id, atBlock) => ({
      ok: true,
      state: atBlock === 700 ? { blockNum: 700, commitment: INITIAL } : { blockNum: 720, commitment: OTHER }
    })
  };

  it.each<[string, Check, string]>([
    ['the reconciler', reconciler, 'pending'],
    ['the tap-time check', tapTime, 'undecided']
  ])(
    '%s never reads that note as absent, so it does not prove the execute dead either',
    async (_label, check, kind) => {
      await Repo.transactions.put(execute());
      const { reads } = heldBy('mtst1other', PAST_X);
      expect(await check(reads)).toBe(kind);
      const row = await read();
      expect(row?.status).toBe(ITransactionStatus.Unconfirmed);
      expect(row?.neverCommittedAt).toBeUndefined();
      expect(row?.submitEvidence?.[0]?.verdict).toBeUndefined();
    }
  );

  it.each<[string, Check]>([
    ['the reconciler', reconciler],
    ['the tap-time check', tapTime]
  ])('%s still completes an execute from a note its own account created', async (_label, check) => {
    await Repo.transactions.put(execute());
    const { reads, noteInclusions } = heldBy(DAPP_ACCOUNT);
    expect(await check(reads)).toBe('landed');
    expect(await read()).toMatchObject({ status: ITransactionStatus.Completed, transactionId: hex(2) });
    expect(noteInclusions.mock.calls).toStrictEqual([[[NOTE], RPC_READ_TIMEOUT_MS, DAPP_ACCOUNT]]);
  });

  it.each<[string, 'send' | 'swap', Check]>([
    ['the reconciler', 'send', reconciler],
    ['the reconciler', 'swap', reconciler],
    ['the tap-time check', 'send', tapTime],
    ['the tap-time check', 'swap', tapTime]
  ])('%s completes a %s from a copy under another sender, asking with no sender', async (_label, type, check) => {
    await Repo.transactions.put(unconfirmed({ type }));
    const { reads, noteInclusions } = heldBy('mtst1other');
    expect(await check(reads)).toBe('landed');
    expect(await read()).toMatchObject({ status: ITransactionStatus.Completed, transactionId: hex(2) });
    expect(noteInclusions.mock.calls).toStrictEqual([[[NOTE], RPC_READ_TIMEOUT_MS]]);
  });

  it.each<[string, ITransaction['extraInputs'], string]>([
    ['settle', { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }, 'settle'],
    ['reclaim', { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }, 'reclaim'],
    ['absent extraInputs', undefined, 'none'],
    ['absent swapSettleKind', { swapOrderTxId: 'swap-1' }, 'none'],
    ['unrecognized swapSettleKind', { swapSettleKind: 'other' as 'settle' }, 'unavailable']
  ])(
    'forwards swapSettleKind (%s) on never_committed swap_settlement consume failures',
    async (_label, extraInputs, expected) => {
      const report = jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure as jest.Mock;
      report.mockClear();
      const id = `swap-settle-verdict-${expected}-${Math.random()}`;
      await Repo.transactions.put(
        unconfirmed({
          id,
          type: 'consume',
          consumeEntryPoint: 'swap_settlement',
          extraInputs
        })
      );
      await judgeAndWrite(id, context(node({ blockNum: 750, commitment: INITIAL })));
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({
          point: 'node_verdict',
          reason: 'never_committed',
          entryPoint: 'swap_settlement',
          swapSettleKind: expected
        })
      );
    }
  );

  it('omits swapSettleKind on never_committed auto_consume and non-consume failures', async () => {
    const report = jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure as jest.Mock;
    for (const [id, overrides] of [
      [
        'auto-consume-verdict',
        {
          type: 'consume' as const,
          consumeEntryPoint: 'auto_consume' as const,
          extraInputs: { swapSettleKind: 'reclaim' as const }
        }
      ],
      [
        'send-swap-entry-verdict',
        {
          type: 'send' as const,
          consumeEntryPoint: 'swap_settlement' as const,
          extraInputs: { swapSettleKind: 'reclaim' as const }
        }
      ]
    ] as const) {
      report.mockClear();
      await Repo.transactions.put(unconfirmed({ id, ...overrides }));
      await judgeAndWrite(id, context(node({ blockNum: 750, commitment: INITIAL })));
      expect(report).toHaveBeenCalledTimes(1);
      expect(report.mock.calls[0][0]).not.toHaveProperty('swapSettleKind');
    }
  });

  it.each<
    [
      string,
      'arcade_gc_purchase' | 'swap_settlement',
      string[],
      ReadonlySet<string> | 'skip' | undefined,
      string | undefined
    ]
  >([
    [
      'self canonical history (arcade_gc_purchase)',
      'arcade_gc_purchase',
      [hex(41)],
      new Set([hex(41).slice(2)]),
      'self_canonical_history'
    ],
    [
      'self canonical history (swap_settlement)',
      'swap_settlement',
      [hex(42)],
      new Set([hex(42).slice(2)]),
      'self_canonical_history'
    ],
    [
      'external or unlisted single note',
      'arcade_gc_purchase',
      [hex(43)],
      new Set([hex(99).slice(2)]),
      'external_or_unlisted'
    ],
    [
      'partial multi-note canonical history',
      'swap_settlement',
      [hex(44), hex(45)],
      new Set([hex(44).slice(2)]),
      'external_or_unlisted'
    ],
    [
      'all multi-note canonical history',
      'swap_settlement',
      [hex(46), hex(47)],
      new Set([hex(46).slice(2), hex(47).slice(2)]),
      'self_canonical_history'
    ],
    ['read failed', 'arcade_gc_purchase', [hex(48)], undefined, 'read_failed'],
    ['skip omitted', 'swap_settlement', [hex(49)], 'skip', undefined]
  ])('annotates spentElsewhereActor for %s', async (_label, entryPoint, noteIds, claimedResult, expectedActor) => {
    const report = jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure as jest.Mock;
    report.mockClear();
    const nullifier = hex(30);
    const id = `spent-elsewhere-${entryPoint}-${Math.random()}`;
    await Repo.transactions.put(
      unconfirmed({
        id,
        type: 'consume',
        consumeEntryPoint: entryPoint,
        noteIds,
        submitEvidence: [entry({ outputNoteIds: [], nullifiers: [nullifier] })]
      })
    );
    const spentNode: NodeReads = {
      ...node({ blockNum: 150, commitment: INITIAL }),
      nullifierHeight: async () => 140
    };
    const outcome = await judgeAndWrite(id, { ...context(spentNode), deferSpentElsewhereReport: true });

    expect(outcome.kind).toBe('never-committed');
    expect(report).not.toHaveBeenCalled();
    if (outcome.kind !== 'never-committed' || outcome.deferredSpentElsewhere === undefined) {
      throw new Error('Expected deferred spent_elsewhere report');
    }
    const readClaimedNotes = jest.fn(async () => claimedResult);
    await flushSpentElsewhereReports([outcome.deferredSpentElsewhere], readClaimedNotes);

    expect(readClaimedNotes).toHaveBeenCalledWith('mtst1acct_s');
    expect(report).toHaveBeenCalledTimes(1);
    const reportedFailure = report.mock.calls[0][0];
    expect(reportedFailure).toMatchObject({
      point: 'node_verdict',
      type: 'consume',
      entryPoint,
      reason: 'never_committed',
      neverCommittedRule: 'spent_elsewhere'
    });
    expect(snapshotSpentElsewhereActor(reportedFailure)).toBe(expectedActor);
  });

  it('classifies a throwing readClaimedNotes as read_failed and falls back past empty or 0x noteIds', async () => {
    const report = jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure as jest.Mock;
    const spentNode: NodeReads = {
      ...node({ blockNum: 150, commitment: INITIAL }),
      nullifierHeight: async () => 140
    };
    await Repo.transactions.put(
      unconfirmed({
        id: 'spent-elsewhere-throw',
        type: 'consume',
        consumeEntryPoint: 'arcade_gc_purchase',
        noteIds: ['', '0x'],
        noteId: hex(51),
        submitEvidence: [entry({ outputNoteIds: [], nullifiers: [hex(30)] })]
      })
    );
    const outcome = await judgeAndWrite('spent-elsewhere-throw', {
      ...context(spentNode),
      deferSpentElsewhereReport: true
    });
    if (outcome.kind !== 'never-committed' || outcome.deferredSpentElsewhere === undefined) {
      throw new Error('Expected deferred spent_elsewhere report after fallback to noteId');
    }
    expect(outcome.deferredSpentElsewhere.noteKeys).toEqual([hex(51).slice(2)]);
    const throwingReader = jest.fn(async () => {
      throw new Error('synthetic guardian failure');
    });
    await flushSpentElsewhereReports([outcome.deferredSpentElsewhere], throwingReader);
    expect(throwingReader).toHaveBeenCalledWith('mtst1acct_s');
    expect(report).toHaveBeenCalledTimes(1);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBe('read_failed');
  });

  it('defers only eligible spent_elsewhere consume rows and reports immediately otherwise', async () => {
    const report = jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure as jest.Mock;
    const spentNode: NodeReads = {
      ...node({ blockNum: 150, commitment: INITIAL }),
      nullifierHeight: async () => 140
    };

    await Repo.transactions.put(
      unconfirmed({
        id: 'spent-positive-control',
        type: 'consume',
        consumeEntryPoint: 'arcade_gc_purchase',
        noteId: hex(60),
        submitEvidence: [entry({ outputNoteIds: [], nullifiers: [hex(30)] })]
      })
    );
    const positive = await judgeAndWrite('spent-positive-control', {
      ...context(spentNode),
      deferSpentElsewhereReport: true
    });
    expect(report).not.toHaveBeenCalled();
    if (positive.kind !== 'never-committed' || positive.deferredSpentElsewhere === undefined) {
      throw new Error('Expected deferred report for positive control');
    }
    const readClaimedNotes = jest.fn(async () => new Set([hex(60).slice(2)]));
    await flushSpentElsewhereReports([positive.deferredSpentElsewhere], readClaimedNotes);
    expect(readClaimedNotes).toHaveBeenCalledWith('mtst1acct_s');
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBe('self_canonical_history');

    report.mockClear();
    await Repo.transactions.put(
      unconfirmed({
        id: 'spent-no-reader',
        type: 'consume',
        consumeEntryPoint: 'arcade_gc_purchase',
        noteId: hex(60),
        submitEvidence: [entry({ outputNoteIds: [], nullifiers: [hex(30)] })]
      })
    );
    const immediate = await judgeAndWrite('spent-no-reader', context(spentNode));
    expect(immediate.kind).toBe('never-committed');
    expect(report).toHaveBeenCalledTimes(1);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBeUndefined();

    report.mockClear();
    await Repo.transactions.put(
      unconfirmed({
        id: 'spent-no-notes',
        type: 'consume',
        consumeEntryPoint: 'arcade_gc_purchase',
        noteIds: ['0x'],
        submitEvidence: [entry({ outputNoteIds: [], nullifiers: [hex(30)] })]
      })
    );
    const noNotes = await judgeAndWrite('spent-no-notes', { ...context(spentNode), deferSpentElsewhereReport: true });
    expect(noNotes.kind).toBe('never-committed');
    expect(noNotes.kind === 'never-committed' ? noNotes.deferredSpentElsewhere : undefined).toBeUndefined();
    expect(report).toHaveBeenCalledTimes(1);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBeUndefined();

    report.mockClear();
    await Repo.transactions.put(
      unconfirmed({
        id: 'spent-non-consume',
        type: 'send',
        noteId: hex(60),
        submitEvidence: [entry({ outputNoteIds: [], nullifiers: [hex(30)] })]
      })
    );
    const nonConsume = await judgeAndWrite('spent-non-consume', {
      ...context(spentNode),
      deferSpentElsewhereReport: true
    });
    expect(nonConsume.kind).toBe('never-committed');
    expect(nonConsume.kind === 'never-committed' ? nonConsume.deferredSpentElsewhere : undefined).toBeUndefined();
    expect(report).toHaveBeenCalledTimes(1);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBeUndefined();

    report.mockClear();
    await Repo.transactions.put(
      unconfirmed({
        id: 'expired-consume',
        type: 'consume',
        consumeEntryPoint: 'swap_settlement',
        noteId: hex(60),
        submitEvidence: [entry({ outputNoteIds: [], nullifiers: [hex(30)] })]
      })
    );
    const expired = await judgeAndWrite('expired-consume', {
      ...context(node({ blockNum: 750, commitment: INITIAL })),
      deferSpentElsewhereReport: true
    });
    expect(expired.kind).toBe('never-committed');
    expect(expired.kind === 'never-committed' ? expired.deferredSpentElsewhere : undefined).toBeUndefined();
    expect(report).toHaveBeenCalledTimes(1);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBeUndefined();
  });

  it('omits spentElsewhereActor for mixed, non-string, blank, or non-hex note identifiers', async () => {
    const report = jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure as jest.Mock;
    const spentNode: NodeReads = {
      ...node({ blockNum: 150, commitment: INITIAL }),
      nullifierHeight: async () => 140
    };
    const cases: Array<[string, Partial<ITransaction>]> = [
      ['mixed-blank', { noteIds: [hex(51), '0x'] }],
      ['mixed-non-string', { noteIds: [hex(51), 123] as unknown as string[] }],
      ['blank-and-non-string', { noteIds: ['0x', 123] as unknown as string[], noteId: hex(51) }],
      ['whitespace-note-ids', { noteIds: ['   '] }],
      ['non-hex-note-id', { noteIds: undefined, noteId: 'not-hex' }],
      ['short-hex-note-id', { noteIds: undefined, noteId: '0xdead' }],
      ['overlong-hex-note-id', { noteIds: undefined, noteId: `0x${'a'.repeat(65)}` }],
      ['non-array-note-ids', { noteIds: {} as unknown as string[], noteId: hex(51) }]
    ];
    for (const [id, overrides] of cases) {
      report.mockClear();
      await Repo.transactions.put(
        unconfirmed({
          id,
          type: 'consume',
          consumeEntryPoint: 'arcade_gc_purchase',
          ...overrides,
          submitEvidence: [entry({ outputNoteIds: [], nullifiers: [hex(30)] })]
        })
      );
      const outcome = await judgeAndWrite(id, { ...context(spentNode), deferSpentElsewhereReport: true });
      expect(outcome.kind).toBe('never-committed');
      expect(outcome.kind === 'never-committed' ? outcome.deferredSpentElsewhere : undefined).toBeUndefined();
      expect(report).toHaveBeenCalledTimes(1);
      expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBeUndefined();
    }
  });

  it('coalesces bare and composite account reads and always reports once on empty noteKeys or malformed sets', async () => {
    const report = jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure as jest.Mock;
    report.mockClear();
    const noteA = hex(71).slice(2);
    const noteB = hex(72).slice(2);
    const readClaimedNotes = jest.fn(async () => new Set([noteA]));
    await flushSpentElsewhereReports(
      [
        { accountId: 'mtst1acct', noteKeys: [noteA], failure: { type: 'consume', reason: 'never_committed' } },
        { accountId: 'mtst1acct_s', noteKeys: [noteB], failure: { type: 'consume', reason: 'never_committed' } }
      ],
      readClaimedNotes
    );
    expect(readClaimedNotes).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(2);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBe('self_canonical_history');
    expect(snapshotSpentElsewhereActor(report.mock.calls[1][0])).toBe('external_or_unlisted');

    report.mockClear();
    readClaimedNotes.mockClear();
    await flushSpentElsewhereReports(
      [{ accountId: 'mtst1acct', noteKeys: [], failure: { type: 'consume', reason: 'never_committed' } }],
      readClaimedNotes
    );
    expect(readClaimedNotes).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBeUndefined();

    report.mockClear();
    await flushSpentElsewhereReports(
      [{ accountId: 'mtst1acct', noteKeys: [noteA], failure: { type: 'consume', reason: 'never_committed' } }],
      async () => null as unknown as ReadonlySet<string>
    );
    expect(report).toHaveBeenCalledTimes(1);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBe('read_failed');

    report.mockClear();
    const throwingSet = {
      has: () => {
        throw new Error('synthetic set failure');
      }
    } as unknown as ReadonlySet<string>;
    await flushSpentElsewhereReports(
      [{ accountId: 'mtst1acct', noteKeys: [noteA], failure: { type: 'consume', reason: 'never_committed' } }],
      async () => throwingSet
    );
    expect(report).toHaveBeenCalledTimes(1);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBe('read_failed');

    report.mockClear();
    mockRetireWasmClientForUnheldTrap.mockClear();
    const trapError = new WebAssembly.RuntimeError('synthetic wasm trap');
    const trapReader = jest.fn(async () => new Set([noteA]));
    mockCanonicalWalletAccountId = () => {
      throw trapError;
    };
    try {
      await flushSpentElsewhereReports(
        [{ accountId: 'mtst1acct', noteKeys: [noteA], failure: { type: 'consume', reason: 'never_committed' } }],
        trapReader
      );
    } finally {
      mockCanonicalWalletAccountId = undefined;
    }
    expect(trapReader).not.toHaveBeenCalled();
    expect(mockRetireWasmClientForUnheldTrap).toHaveBeenCalledWith(trapError);
    expect(report).toHaveBeenCalledTimes(1);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBeUndefined();

    report.mockClear();
    mockRetireWasmClientForUnheldTrap.mockClear();
    const plainReader = jest.fn(async () => new Set([noteA]));
    mockCanonicalWalletAccountId = () => {
      throw new Error('synthetic non-trap error');
    };
    try {
      await flushSpentElsewhereReports(
        [{ accountId: 'mtst1acct', noteKeys: [noteA], failure: { type: 'consume', reason: 'never_committed' } }],
        plainReader
      );
    } finally {
      mockCanonicalWalletAccountId = undefined;
    }
    expect(plainReader).not.toHaveBeenCalled();
    expect(mockRetireWasmClientForUnheldTrap).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBeUndefined();

    report.mockClear();
    let resolveFirst: (value: ReadonlySet<string>) => void = () => {};
    let resolveSecond: (value: ReadonlySet<string>) => void = () => {};
    const readerA = jest.fn(
      () =>
        new Promise<ReadonlySet<string>>(resolve => {
          resolveFirst = resolve;
        })
    );
    const readerB = jest.fn(
      () =>
        new Promise<ReadonlySet<string>>(resolve => {
          resolveSecond = resolve;
        })
    );
    const flushA = flushSpentElsewhereReports(
      [{ accountId: 'mtst1acct', noteKeys: [noteA], failure: { type: 'consume', reason: 'never_committed' } }],
      readerA
    );
    const flushB = flushSpentElsewhereReports(
      [{ accountId: 'mtst1acct_s', noteKeys: [noteA], failure: { type: 'consume', reason: 'never_committed' } }],
      readerB
    );
    resolveFirst(new Set([noteA]));
    resolveSecond(new Set());
    await Promise.all([flushA, flushB]);
    expect(readerA).toHaveBeenCalledTimes(1);
    expect(readerB).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(2);
    expect(snapshotSpentElsewhereActor(report.mock.calls[0][0])).toBe('self_canonical_history');
    expect(snapshotSpentElsewhereActor(report.mock.calls[1][0])).toBe('external_or_unlisted');

    report.mockClear();
    const blankIdReader = jest.fn(async () => new Set([noteA]));
    await flushSpentElsewhereReports(
      [
        { accountId: '', noteKeys: [noteA], failure: { type: 'consume', reason: 'never_committed' } },
        { accountId: '   ', noteKeys: [noteA], failure: { type: 'consume', reason: 'never_committed' } },
        { accountId: ' _tag1', noteKeys: [noteA], failure: { type: 'consume', reason: 'never_committed' } }
      ],
      blankIdReader
    );
    expect(blankIdReader).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(3);
    expect(report.mock.calls.map(call => snapshotSpentElsewhereActor(call[0]))).toEqual([
      undefined,
      undefined,
      undefined
    ]);
  });
});
