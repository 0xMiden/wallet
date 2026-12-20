import * as Repo from 'lib/miden/repo';
import { unattendedClaimBackoffSec } from 'lib/miden/transaction/claim-backoff';
import { USER_CANCELLED_TRANSACTION_REASON } from 'lib/miden/transaction/constants';

import { BRIDGE_DELIVERY_TIMED_OUT } from './bridge-in';
import {
  canShowDepositClaimFailure,
  getDepositClaimFailure,
  getDepositMintClaim,
  readDepositClaimFailure
} from './bridge-in-claim';
import { IBridgedReceiveExtraInputs, IBridgedReceivePhase, ITransaction, ITransactionStatus } from '../db/types';

// Real store and real rules: only the SDK's id parse and the discovered native asset are stood in for.
const USDCX_FAUCET = 'mtst1usdcxfaucet000000000000000';
const OTHER_FAUCET = 'mtst1otherfaucet000000000000000';
const ACCOUNT = 'mtst1account000000000000000000';
const OTHER_ACCOUNT = 'mtst1otheraccount00000000000000';
jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual('@miden-sdk/miden-sdk/lazy'),
  AccountId: { fromHex: (hex: string) => ({ toString: () => hex.toLowerCase() }) },
  Address: {
    fromBech32: (address: string) => {
      const known: Record<string, string> = {
        mtst1usdcxfaucet000000000000000: '0x4cbdcaffe75f0a317482224dae6436',
        mtst1otherfaucet000000000000000: '0x0b372f2735e33e91216d995bf29b91',
        mtst1account000000000000000000: '0x8da911727d5b53916f2c221c00c091',
        mtst1otheraccount00000000000000: '0x0123456789abcdef0123456789ab00'
      };
      const hex = known[address];
      if (hex === undefined) throw new Error(`invalid bech32 address: ${address}`);
      return { accountId: () => ({ toString: () => hex }) };
    }
  }
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetId: async () => '0x4cbdcaffe75f0a317482224dae6436'
}));

const NATIVE = '0x4cbdcaffe75f0a317482224dae6436';
const DEPOSIT = 1_000_000n;
const now = () => Math.floor(Date.now() / 1000);

const addDeposit = async (
  id: string,
  phase: IBridgedReceivePhase,
  initiatedAt: number,
  extra: Partial<IBridgedReceiveExtraInputs> = {},
  row: Partial<ITransaction> = {}
): Promise<ITransaction> => {
  const deposit: ITransaction = {
    id,
    type: 'bridged-receive',
    accountId: ACCOUNT,
    amount: DEPOSIT,
    faucetId: USDCX_FAUCET,
    status: ITransactionStatus.Completed,
    displayIcon: 'RECEIVE',
    initiatedAt,
    extraInputs: {
      provider: 'usdcx',
      phase,
      sourceAddress: '0xsource',
      sourceAmount: '1',
      sourceSymbol: 'USDC',
      evmTxHash: `0x${'5'.repeat(64)}`,
      readyAt: phase === 'ready' ? initiatedAt : undefined,
      ...extra
    },
    ...row
  };
  await Repo.transactions.add(deposit);
  return deposit;
};

interface ClaimOptions {
  status?: ITransactionStatus;
  initiatedAt: number;
  completedAt?: number;
  notes?: Array<{ id: string; amount?: bigint; sender?: string; faucetId?: string }>;
  accountId?: string;
  error?: string;
  rawError?: string;
  restoredFromBackup?: boolean;
}

const addClaim = async (id: string, options: ClaimOptions): Promise<void> => {
  const notes = (options.notes ?? [{ id: 'note-1' }]).map(note => ({
    id: note.id,
    senderAddress: note.sender ?? USDCX_FAUCET,
    faucetId: note.faucetId ?? USDCX_FAUCET,
    amount: note.amount ?? DEPOSIT
  }));
  const status = options.status ?? ITransactionStatus.Failed;
  await Repo.transactions.add({
    id,
    type: 'consume',
    accountId: options.accountId ?? ACCOUNT,
    status,
    displayIcon: 'RECEIVE',
    initiatedAt: options.initiatedAt,
    completedAt: options.completedAt ?? (status === ITransactionStatus.Failed ? options.initiatedAt + 5 : undefined),
    noteId: notes[0]?.id,
    noteIds: notes.map(note => note.id),
    consumedNotes: notes,
    faucetId: USDCX_FAUCET,
    secondaryAccountId: USDCX_FAUCET,
    amount: notes.reduce((sum, note) => sum + note.amount, 0n),
    error: status === ITransactionStatus.Failed ? (options.error ?? 'Proof failed') : undefined,
    rawError: status === ITransactionStatus.Failed ? options.rawError : undefined,
    consumeEntryPoint: 'auto_consume',
    ...(options.restoredFromBackup ? { restoredFromBackup: true } : {})
  });
};

const read = (deposit: ITransaction) => readDepositClaimFailure(deposit, NATIVE);

beforeEach(async () => {
  await Repo.transactions.clear();
});

describe('readDepositClaimFailure', () => {
  it('names the failed claim of an attested deposit note, with its error and next attempt', async () => {
    const start = now() - 3600;
    const deposit = await addDeposit('deposit', 'ready', start);
    await addClaim('claim', { initiatedAt: start + 60, error: 'Proof failed', rawError: 'kernel: stack underflow' });

    const failure = await read(deposit);

    expect(failure).toMatchObject({
      noteId: 'note-1',
      claimId: 'claim',
      error: 'Proof failed',
      rawError: 'kernel: stack underflow',
      failedAt: start + 65,
      failureCount: 1,
      nextAttemptAt: start + 65 + unattendedClaimBackoffSec(1),
      entryPoint: 'auto_consume'
    });
  });

  it('finds the note in a batch claim by its own facts', async () => {
    const start = now() - 3600;
    const deposit = await addDeposit('deposit', 'ready', start);
    await addClaim('batch', {
      initiatedAt: start + 60,
      notes: [{ id: 'other-note', amount: 5n }, { id: 'note-1' }]
    });

    expect((await read(deposit))?.noteId).toBe('note-1');
  });

  it('shows the claim on a deposit the reconciler timed out after Circle attested it', async () => {
    const start = now() - 9 * 24 * 3600;
    const deposit = await addDeposit('deposit', 'failed', start, {
      readyAt: start + 600,
      error: BRIDGE_DELIVERY_TIMED_OUT
    });
    await addClaim('claim', { initiatedAt: start + 700 });

    expect((await read(deposit))?.claimId).toBe('claim');
  });

  it('shows the claim on a ready deposit past its delivery window', async () => {
    const start = now() - 9 * 24 * 3600;
    const deposit = await addDeposit('deposit', 'ready', start);
    await addClaim('claim', { initiatedAt: start + 700 });

    expect((await read(deposit))?.claimId).toBe('claim');
  });

  it('shows nothing once a later claim of the note is live or completed', async () => {
    const start = now() - 3600;
    const deposit = await addDeposit('deposit', 'ready', start);
    await addClaim('failed', { initiatedAt: start + 60 });
    await addClaim('live', { initiatedAt: start + 120, status: ITransactionStatus.Queued });

    expect(await read(deposit)).toBeUndefined();

    await Repo.transactions.update('live', { status: ITransactionStatus.Completed, completedAt: start + 200 });
    expect(await read(deposit)).toBeUndefined();
  });

  // A restored receipt is not evidence that a note was delivered: a note only such a receipt names stays the live
  // deposit's.
  it('keeps the failed claim of a note that only a restored receipt names', async () => {
    const start = now() - 3600;
    const deposit = await addDeposit('deposit', 'ready', start);
    await addDeposit('restored', 'received', start - 600, { midenNoteId: 'note-1' }, { restoredFromBackup: true });
    await addClaim('claim', { initiatedAt: start + 60 });

    expect(await read(deposit)).toMatchObject({ noteId: 'note-1', claimId: 'claim' });
  });

  it('shows nothing when the user cancelled the last claim', async () => {
    const start = now() - 3600;
    const deposit = await addDeposit('deposit', 'ready', start);
    await addClaim('claim', { initiatedAt: start + 60, error: USER_CANCELLED_TRANSACTION_REASON });

    expect(await read(deposit)).toBeUndefined();
  });

  it.each([
    ['a note of another amount', { notes: [{ id: 'note-1', amount: DEPOSIT + 1n }] }],
    ['a note another sender sent', { notes: [{ id: 'note-1', sender: OTHER_FAUCET }] }],
    ['a note of another faucet', { notes: [{ id: 'note-1', faucetId: OTHER_FAUCET }] }],
    ['a claim of another account', { accountId: OTHER_ACCOUNT }],
    ['a claim restored from a backup', { restoredFromBackup: true }]
  ])('does not take %s', async (_name, options) => {
    const start = now() - 3600;
    const deposit = await addDeposit('deposit', 'ready', start);
    await addClaim('claim', { initiatedAt: start + 60, ...options });

    expect(await read(deposit)).toBeUndefined();
  });

  it('does not take a claim made before the deposit', async () => {
    const start = now() - 3600;
    await addClaim('claim', { initiatedAt: start - 60 });
    const deposit = await addDeposit('deposit', 'ready', start);

    expect(await read(deposit)).toBeUndefined();
  });

  it.each<[string, IBridgedReceivePhase, Partial<ITransaction>]>([
    ['a deposit still in delivery', 'delivering', {}],
    ['a received deposit', 'received', {}],
    ['a deposit restored from a backup', 'ready', { restoredFromBackup: true }]
  ])('shows nothing on %s', async (_name, phase, row) => {
    const start = now() - 3600;
    const deposit = await addDeposit('deposit', phase, start, {}, row);
    await addClaim('claim', { initiatedAt: start + 60 });

    expect(canShowDepositClaimFailure(deposit)).toBe(false);
    expect(await read(deposit)).toBeUndefined();
  });

  it('gives one failed note to one deposit when two deposits have the same amount', async () => {
    const start = now() - 3600;
    const older = await addDeposit('older', 'ready', start);
    const newer = await addDeposit('newer', 'ready', start + 30);
    await addClaim('claim', { initiatedAt: start + 60 });

    expect((await read(older))?.claimId).toBe('claim');
    expect(await read(newer)).toBeUndefined();
  });

  it('gives each of two failed notes to its own deposit, the oldest claim first', async () => {
    const start = now() - 3600;
    const older = await addDeposit('older', 'ready', start);
    const newer = await addDeposit('newer', 'ready', start + 30);
    await addClaim('claim-a', { initiatedAt: start + 60, notes: [{ id: 'note-a' }] });
    await addClaim('claim-b', { initiatedAt: start + 90, notes: [{ id: 'note-b' }] });

    expect((await read(older))?.noteId).toBe('note-a');
    expect((await read(newer))?.noteId).toBe('note-b');
  });

  it('gives the note to an attested deposit before an older one still in delivery', async () => {
    const start = now() - 3600;
    await addDeposit('delivering', 'delivering', start);
    const ready = await addDeposit('ready', 'ready', start + 30);
    await addClaim('claim', { initiatedAt: start + 60 });

    expect((await read(ready))?.claimId).toBe('claim');
  });

  // A retry of the older deposit's note must not move the newer deposit's failed note onto the older deposit.
  it('keeps each deposit its own note while the older note is claimed again', async () => {
    const start = now() - 3600;
    const older = await addDeposit('older', 'ready', start);
    const newer = await addDeposit('newer', 'ready', start + 30);
    await addClaim('claim-a', { initiatedAt: start + 60, notes: [{ id: 'note-a' }] });
    await addClaim('claim-b', { initiatedAt: start + 90, notes: [{ id: 'note-b' }] });

    // A retry that queues a new claim of note A beside its failed one.
    await addClaim('retry-a', {
      initiatedAt: start + 120,
      status: ITransactionStatus.Queued,
      notes: [{ id: 'note-a' }]
    });
    expect(await read(older)).toBeUndefined();
    expect((await read(newer))?.noteId).toBe('note-b');
    expect((await getDepositMintClaim(older))?.noteId).toBe('note-a');

    // A retry that requeues A's failed row in place: the queue's time moves past B's claim, the first queue time stays.
    await Repo.transactions.delete('retry-a');
    await Repo.transactions.update('claim-a', {
      status: ITransactionStatus.Queued,
      error: undefined,
      initiatedAt: start + 150,
      firstInitiatedAt: start + 60
    });
    expect(await read(older)).toBeUndefined();
    expect((await read(newer))?.noteId).toBe('note-b');
    expect((await getDepositMintClaim(older))?.noteId).toBe('note-a');

    // Once A's claim completes, the note is no longer a candidate: its completion pairs the older deposit, which
    // leaves it received, and B stays with the newer deposit.
    await Repo.transactions.update('claim-a', { status: ITransactionStatus.Completed, completedAt: start + 200 });
    await Repo.transactions.update('older', { extraInputs: { ...older.extraInputs, phase: 'received' } });
    expect(await getDepositMintClaim({ ...older, extraInputs: { ...older.extraInputs, phase: 'received' } })).toBe(
      undefined
    );
    expect((await read(newer))?.noteId).toBe('note-b');
    expect((await getDepositMintClaim(newer))?.noteId).toBe('note-b');
  });

  it('getDepositClaimFailure reads the native asset itself', async () => {
    const start = now() - 3600;
    const deposit = await addDeposit('deposit', 'ready', start);
    await addClaim('claim', { initiatedAt: start + 60 });

    expect((await getDepositClaimFailure(deposit))?.claimId).toBe('claim');
  });
});
