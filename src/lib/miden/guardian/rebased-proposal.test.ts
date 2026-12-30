import { bridgeRequestHash } from 'lib/bridge/operation';
import type { ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { snapshotCrashDiagnostics } from 'lib/telemetry/crash-diagnostics';

import type { MultisigService } from './index';
import { OUTGOING_SPEND_TYPES, proposeRebased, shortfallTargetOf } from './rebased-proposal';

jest.mock('lib/miden/repo', () => ({
  transactions: { where: jest.fn() }
}));
jest.mock('lib/bridge/operation', () => ({
  ...jest.requireActual<typeof import('lib/bridge/operation')>('lib/bridge/operation'),
  assertSepoliaBurnCurrent: jest.fn()
}));

it('includes register-name in OUTGOING_SPEND_TYPES and builds its shortfall target', () => {
  expect(OUTGOING_SPEND_TYPES.has('register-name')).toBe(true);
  expect(
    shortfallTargetOf({
      type: 'register-name',
      faucetId: 'mtst1miden',
      amount: 20_000_000n
    } as ITransaction)
  ).toEqual({ faucetId: 'mtst1miden', amount: 20_000_000n });
});

it('accounts for same-faucet claimPacket fee dust and refuses cross-faucet understatement', () => {
  expect(
    shortfallTargetOf({
      type: 'send',
      faucetId: 'mtst1native',
      amount: 1000n,
      extraInputs: {
        claimPacket: { slotCount: 3, feeDustPerSlot: '50', feeDustFaucetId: 'mtst1native' }
      }
    } as ITransaction)
  ).toEqual({ faucetId: 'mtst1native', amount: 1150n });

  expect(
    shortfallTargetOf({
      type: 'send',
      faucetId: 'mtst1token',
      amount: 1000n,
      extraInputs: {
        claimPacket: { slotCount: 3, feeDustPerSlot: '50', feeDustFaucetId: 'mtst1native' }
      }
    } as ITransaction)
  ).toBeUndefined();
});

describe('proposeRebased Sepolia burn binding persistence', () => {
  const initialBytes = new Uint8Array([1, 2, 3]);
  const rebasedBytes = new Uint8Array([4, 5, 6]);
  const initialHash = bridgeRequestHash(initialBytes);
  const rebasedHash = bridgeRequestHash(rebasedBytes);
  const makeTx = () =>
    ({
      id: 'sep-tx',
      type: 'bridged-send',
      faucetId: 'mtst1usdcx',
      amount: 3_000_000n,
      requestBytes: initialBytes,
      extraInputs: {
        provider: 'usdcx',
        destinationNetwork: 11155111,
        bridgeOperation: {
          version: 1,
          owner: 'wallet',
          operationId: 'op-1',
          revision: 'rev-1',
          review: {},
          sepoliaBurn: { unlockId: 'u-1', noteId: 'note-1', requestHash: initialHash, expiresAt: 9999999999 }
        }
      }
    }) as unknown as ITransaction;
  const makeService = () =>
    ({
      createRebasedCustomProposal: jest.fn(async () => ({
        proposal: { id: 'prop-1', nonce: 1 },
        requestBytes: rebasedBytes
      }))
    }) as unknown as MultisigService;

  beforeEach(() => {
    jest.mocked(Repo.transactions.where).mockReset();
  });

  it('persists rebased requestBytes and requestHash before updating the in-memory row', async () => {
    const tx = makeTx();
    const stored = makeTx();
    jest.mocked(Repo.transactions.where).mockReturnValue({
      modify: jest.fn(async (fn: (row: ITransaction) => void) => {
        expect(tx.requestBytes).toBe(initialBytes);
        expect(tx.extraInputs?.bridgeOperation?.sepoliaBurn?.requestHash).toBe(initialHash);
        fn(stored);
        return 1;
      })
    } as never);
    await proposeRebased(makeService(), tx, initialBytes, 'custom');
    expect(stored.requestBytes).toBe(rebasedBytes);
    expect(stored.extraInputs?.bridgeOperation?.sepoliaBurn?.requestHash).toBe(rebasedHash);
    expect(tx.requestBytes).toBe(rebasedBytes);
    expect(tx.extraInputs?.bridgeOperation?.sepoliaBurn?.requestHash).toBe(rebasedHash);
  });

  it('leaves both stored and in-memory rows unchanged on identity mismatch or modify failure', async () => {
    const tx = makeTx();
    const stored = makeTx();
    stored.extraInputs!.bridgeOperation!.revision = 'rev-2';
    jest.mocked(Repo.transactions.where).mockReturnValue({
      modify: jest.fn(async (fn: (row: ITransaction) => void) => {
        fn(stored);
        return 1;
      })
    } as never);
    const mismatchErr = await proposeRebased(makeService(), tx, initialBytes, 'custom').catch((err: unknown) => err);
    expect(mismatchErr).toEqual(new Error('Bridge operation identity changed'));
    expect(snapshotCrashDiagnostics(mismatchErr)).toMatchObject({ proposalStep: 'rebased_request_persist' });
    expect(stored.requestBytes).toBe(initialBytes);
    expect(stored.extraInputs?.bridgeOperation?.sepoliaBurn?.requestHash).toBe(initialHash);
    expect(tx.requestBytes).toBe(initialBytes);
    expect(tx.extraInputs?.bridgeOperation?.sepoliaBurn?.requestHash).toBe(initialHash);

    jest.mocked(Repo.transactions.where).mockReturnValue({
      modify: jest.fn(async () => {
        throw new Error('storage failed');
      })
    } as never);
    await expect(proposeRebased(makeService(), tx, initialBytes, 'custom')).rejects.toThrow('storage failed');
    expect(tx.requestBytes).toBe(initialBytes);
    expect(tx.extraInputs?.bridgeOperation?.sepoliaBurn?.requestHash).toBe(initialHash);
  });

  it('rejects when modify updates 0 rows or stored bytes and hash changed together under the same revision', async () => {
    const tx = makeTx();
    jest.mocked(Repo.transactions.where).mockReturnValue({
      modify: jest.fn(async () => 0)
    } as never);
    const zeroRowErr = await proposeRebased(makeService(), tx, initialBytes, 'custom').catch((err: unknown) => err);
    expect(zeroRowErr).toEqual(new Error('Bridge operation identity changed'));
    expect(snapshotCrashDiagnostics(zeroRowErr)).toMatchObject({ proposalStep: 'rebased_request_persist' });
    expect(tx.requestBytes).toBe(initialBytes);
    expect(tx.extraInputs?.bridgeOperation?.sepoliaBurn?.requestHash).toBe(initialHash);

    const replacedBytes = new Uint8Array([9, 9, 9]);
    const replacedHash = bridgeRequestHash(replacedBytes);
    const stored = makeTx();
    stored.requestBytes = replacedBytes;
    stored.extraInputs!.bridgeOperation!.sepoliaBurn!.requestHash = replacedHash;
    jest.mocked(Repo.transactions.where).mockReturnValue({
      modify: jest.fn(async (fn: (row: ITransaction) => void) => {
        fn(stored);
        return 1;
      })
    } as never);
    const replacedErr = await proposeRebased(makeService(), tx, initialBytes, 'custom').catch((err: unknown) => err);
    expect(replacedErr).toEqual(new Error('Bridge operation identity changed'));
    expect(snapshotCrashDiagnostics(replacedErr)).toMatchObject({ proposalStep: 'rebased_request_persist' });
    expect(stored.requestBytes).toBe(replacedBytes);
    expect(stored.extraInputs?.bridgeOperation?.sepoliaBurn?.requestHash).toBe(replacedHash);
    expect(tx.requestBytes).toBe(initialBytes);
    expect(tx.extraInputs?.bridgeOperation?.sepoliaBurn?.requestHash).toBe(initialHash);
  });

  it('rejects when binding.noteId is mutated in memory during createRebasedCustomProposal', async () => {
    const tx = makeTx();
    const stored = makeTx();
    const service = {
      createRebasedCustomProposal: jest.fn(async () => {
        tx.extraInputs!.bridgeOperation!.sepoliaBurn!.noteId = 'note-mutated';
        stored.extraInputs!.bridgeOperation!.sepoliaBurn!.noteId = 'note-mutated';
        return { proposal: { id: 'prop-1', nonce: 1 }, requestBytes: rebasedBytes };
      })
    } as unknown as MultisigService;
    jest.mocked(Repo.transactions.where).mockReturnValue({
      modify: jest.fn(async (fn: (row: ITransaction) => void) => {
        fn(stored);
        return 1;
      })
    } as never);
    await expect(proposeRebased(service, tx, initialBytes, 'custom')).rejects.toThrow(
      'Bridge operation identity changed'
    );
    expect(tx.requestBytes).toBe(initialBytes);
  });

  it('invokes onPersistFailed with the pushed proposal on identity mismatch, 0 updated rows, or storage failure', async () => {
    const onPersistFailed = jest.fn(async () => undefined);
    const tx = makeTx();
    const stored = makeTx();
    stored.extraInputs!.bridgeOperation!.revision = 'rev-2';
    jest.mocked(Repo.transactions.where).mockReturnValue({
      modify: jest.fn(async (fn: (row: ITransaction) => void) => {
        fn(stored);
        return 1;
      })
    } as never);
    await expect(proposeRebased(makeService(), tx, initialBytes, 'custom', undefined, onPersistFailed)).rejects.toThrow(
      'Bridge operation identity changed'
    );
    expect(onPersistFailed).toHaveBeenCalledTimes(1);
    expect(onPersistFailed).toHaveBeenLastCalledWith({ id: 'prop-1', nonce: 1 });

    onPersistFailed.mockClear();
    jest.mocked(Repo.transactions.where).mockReturnValue({
      modify: jest.fn(async () => 0)
    } as never);
    await expect(proposeRebased(makeService(), tx, initialBytes, 'custom', undefined, onPersistFailed)).rejects.toThrow(
      'Bridge operation identity changed'
    );
    expect(onPersistFailed).toHaveBeenCalledTimes(1);
    expect(onPersistFailed).toHaveBeenLastCalledWith({ id: 'prop-1', nonce: 1 });

    onPersistFailed.mockClear();
    jest.mocked(Repo.transactions.where).mockReturnValue({
      modify: jest.fn(async () => {
        throw new Error('storage failed');
      })
    } as never);
    await expect(proposeRebased(makeService(), tx, initialBytes, 'custom', undefined, onPersistFailed)).rejects.toThrow(
      'storage failed'
    );
    expect(onPersistFailed).toHaveBeenCalledTimes(1);
    expect(onPersistFailed).toHaveBeenLastCalledWith({ id: 'prop-1', nonce: 1 });
  });

  it('rejects and invokes onPersistFailed when a non-Sepolia row returns 0 updated rows', async () => {
    const onPersistFailed = jest.fn(async () => undefined);
    const tx = {
      id: 'plain-tx',
      type: 'send',
      faucetId: 'mtst1miden',
      amount: 1_000_000n,
      requestBytes: initialBytes
    } as unknown as ITransaction;
    jest.mocked(Repo.transactions.where).mockReturnValue({
      modify: jest.fn(async () => 0)
    } as never);
    await expect(proposeRebased(makeService(), tx, initialBytes, 'custom', undefined, onPersistFailed)).rejects.toThrow(
      'Transaction row missing for rebased proposal'
    );
    expect(onPersistFailed).toHaveBeenCalledTimes(1);
    expect(onPersistFailed).toHaveBeenLastCalledWith({ id: 'prop-1', nonce: 1 });
    expect(tx.requestBytes).toBe(initialBytes);
  });
});
