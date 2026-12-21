import {
  IConsumeMidenNameExtraInputs,
  IMidenNameClaimLink,
  IRegisterNameExtraInputs,
  ITransaction,
  ITransactionStatus,
  MidenNamePhase,
  RegisterNameTransaction
} from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { _resetCanonicalWalletAccountIdsForTest } from 'lib/miden/sdk/helpers';

import { setMidenNameDeployment } from './deployment';
import type { RegistrationNoteState, RegistryDeliveryScan } from './reads';
import { TESTNET_MIDEN_NAME_DEPLOYMENT } from './test-support/deployment';
import { reconcileMidenNameRegistrations } from './tracker';

let mockNetwork = 'testnet';
let mockSupported = true;
let mockWasmReady = false;
const mockEnsureSdkWasmReady = jest.fn(async () => {
  mockWasmReady = true;
});
const mockInitBridgeConfig = jest.fn(async () => undefined);
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveRpcUrl: () => 'https://rpc-a.example',
  getEffectiveNetworkName: () => mockNetwork
}));
jest.mock('lib/miden-chain/constants', () => ({
  ensureSdkWasmReady: () => mockEnsureSdkWasmReady()
}));
jest.mock('lib/remote-config/runtime', () => ({
  initBridgeConfig: () => mockInitBridgeConfig()
}));
jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const actual = jest.requireActual('@miden-sdk/miden-sdk/lazy');
  const map: Record<string, string> = {
    mtst1regqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq: '0x16fb70069eed60110c6207189c8237',
    mtst1faucetqqqqqqqqqqqqqqqqqqqqqqqqqqqq: '0x4cbdcaffe75f0a317482224dae6436',
    mtst1account: '0xaccc0000000000000000000000000001'
  };
  return {
    ...actual,
    AccountId: Object.assign(jest.fn(), actual.AccountId, {
      fromHex: jest.fn((hex: string) => {
        if (!mockWasmReady) throw new Error('WASM not initialized');
        return { toString: () => hex.toLowerCase() };
      })
    }),
    Address: Object.assign(jest.fn(), actual.Address, {
      fromBech32: jest.fn((bech32: string) => {
        if (!mockWasmReady) throw new Error('WASM not initialized');
        const hex = map[bech32];
        if (!hex) throw new Error(`Unknown bech32 address: ${bech32}`);
        return { accountId: () => ({ toString: () => hex }) };
      })
    })
  };
});
jest.mock('./config', () => ({
  isMidenNameSupported: () => mockSupported
}));
jest.mock('lib/settings/helpers', () => ({
  isDelegateProofEnabled: () => true
}));

const mockFetchState = jest.fn<Promise<RegistrationNoteState>, [string]>();
const mockFetchIssued = jest.fn<Promise<boolean>, [string]>();
const mockFindDelivery = jest.fn<
  Promise<RegistryDeliveryScan>,
  [{ accountId: string; fromBlock: number; label: string }]
>();
const mockChainTip = jest.fn<Promise<number>, []>();
jest.mock('./reads', () => ({
  fetchRegistrationNoteState: (noteId: string) => mockFetchState(noteId),
  fetchMidenNameIssued: (label: string) => mockFetchIssued(label),
  findRegistryDeliveryNoteIds: (args: { accountId: string; fromBlock: number; label: string }) =>
    mockFindDelivery(args),
  getChainTip: () => mockChainTip()
}));

const mockFetchDomainRecordAccount = jest.fn<Promise<string | null>, [string]>();
jest.mock('./resolver', () => ({
  fetchDomainRecordAccount: (label: string) => mockFetchDomainRecordAccount(label)
}));

const TERMINAL: MidenNamePhase[] = ['owned', 'failed'];

// Small copies of the monotonic helpers in complete.ts, on the real (fake-indexeddb) Dexie.
jest.mock('lib/miden/transaction/complete', () => ({
  patchRegisterNameExtraInputs: async (
    id: string,
    patch: Partial<IRegisterNameExtraInputs>,
    options: { expectPhase?: MidenNamePhase } = {}
  ): Promise<boolean> => {
    let written = false;
    await Repo.transactions.where({ id }).modify(tx => {
      const inputs: IRegisterNameExtraInputs | undefined = tx.extraInputs;
      if (tx.type !== 'register-name' || tx.restoredFromBackup || !inputs) return false;
      if (options.expectPhase !== undefined && inputs.phase !== options.expectPhase) return false;
      const next = patch.phase ?? inputs.phase;
      if (next !== inputs.phase && TERMINAL.includes(inputs.phase)) return false;
      tx.extraInputs = { ...inputs, ...patch, phase: next };
      written = true;
      return undefined;
    });
    return written;
  },
  promoteLandedRegisterNameRow: async (
    id: string,
    patch: Partial<IRegisterNameExtraInputs> = {},
    options: { expectPhase?: MidenNamePhase } = {}
  ): Promise<IRegisterNameExtraInputs | undefined> => {
    let written: IRegisterNameExtraInputs | undefined;
    await Repo.transactions.where({ id }).modify(tx => {
      const inputs: IRegisterNameExtraInputs | undefined = tx.extraInputs;
      if (
        tx.type !== 'register-name' ||
        tx.restoredFromBackup ||
        (tx.status !== ITransactionStatus.Failed && tx.status !== ITransactionStatus.Unconfirmed) ||
        !inputs
      ) {
        return false;
      }
      if (options.expectPhase !== undefined && inputs.phase !== options.expectPhase) return false;
      const defaultPhase: MidenNamePhase = inputs.phase === 'requested' ? 'submitted' : inputs.phase;
      const next = patch.phase ?? defaultPhase;
      if (next !== inputs.phase && TERMINAL.includes(inputs.phase)) return false;
      const updated: IRegisterNameExtraInputs = { ...inputs, ...patch, phase: next };
      tx.extraInputs = updated;
      tx.status = ITransactionStatus.Completed;
      tx.stage = 'complete';
      tx.error = undefined;
      tx.rawError = undefined;
      tx.displayIcon = 'SEND';
      tx.displayMessage = 'Name requested';
      written = updated;
      return undefined;
    });
    return written;
  }
}));

const mockInitiateFromId = jest.fn<
  Promise<string>,
  [
    string,
    string,
    boolean | undefined,
    boolean | undefined,
    string | undefined,
    string | undefined,
    IMidenNameClaimLink | undefined
  ]
>();
jest.mock('lib/miden/transaction/initiate', () => ({
  initiateConsumeTransactionFromId: (
    accountId: string,
    noteId: string,
    delegate: boolean | undefined,
    manualRetry: boolean | undefined,
    dappOrigin?: string,
    entryPoint?: string,
    midenNameClaim?: IMidenNameClaimLink
  ) => mockInitiateFromId(accountId, noteId, delegate, manualRetry, dappOrigin, entryPoint, midenNameClaim),
  tagConsumeAsMidenNameClaim: async (
    txId: string,
    label: string,
    registerTxId: string,
    noteId?: string
  ): Promise<boolean> => {
    const link: IMidenNameClaimLink = { label, registerTxId };
    let tagged = false;
    await Repo.transactions.where({ id: txId }).modify(tx => {
      if (tx.type !== 'consume' || tx.restoredFromBackup) return false;
      const current: Partial<IConsumeMidenNameExtraInputs> & Record<string, unknown> = tx.extraInputs ?? {};
      if (noteId === undefined) {
        tx.extraInputs = { ...current, midenNameClaim: link };
        tagged = true;
        return undefined;
      }
      const normalized = noteId.toLowerCase();
      const existingClaims = current.midenNameClaims ?? {};
      if (existingClaims[normalized] && existingClaims[normalized]!.registerTxId !== registerTxId) return false;
      const isBatch = (tx.noteIds?.length ?? 0) > 1;
      if (isBatch) {
        tx.extraInputs = { ...current, midenNameClaims: { ...existingClaims, [normalized]: link } };
      } else {
        tx.extraInputs = {
          ...current,
          midenNameClaim: link,
          midenNameClaims: { ...existingClaims, [normalized]: link }
        };
      }
      tagged = true;
      return undefined;
    });
    return tagged;
  }
}));

const ACCOUNT = 'mtst1account';
const REGISTRY_BECH32 = 'mtst1regqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
const PAYMENT_BECH32 = 'mtst1faucetqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
const startProcessing = jest.fn();

function registerRow(
  label: string,
  phase: MidenNamePhase,
  status: ITransactionStatus = ITransactionStatus.Completed,
  extra: Partial<IRegisterNameExtraInputs> = {}
): ITransaction {
  const row: ITransaction = new RegisterNameTransaction({
    accountId: ACCOUNT,
    label,
    network: 'testnet',
    paymentFaucetId: PAYMENT_BECH32,
    registryAccountId: REGISTRY_BECH32,
    priceBaseUnits: 20_000_000n,
    networkFeeBaseUnits: 210n,
    requestBytes: new Uint8Array([1]),
    registrationNoteId: `0xnote-${label}`,
    reclaimHeight: 1300,
    builtAtBlock: 1000
  });
  row.status = status;
  row.extraInputs = { ...row.extraInputs, phase, ...extra };
  return row;
}

function consumeRow(id: string, noteId: string, status: ITransactionStatus, extraInputs?: object): ITransaction {
  return {
    id,
    type: 'consume',
    accountId: ACCOUNT,
    noteId,
    noteIds: [noteId],
    status,
    initiatedAt: 1,
    displayIcon: 'RECEIVE',
    ...(extraInputs ? { extraInputs } : {})
  };
}

async function inputsOf(id: string): Promise<IRegisterNameExtraInputs> {
  const row = await Repo.transactions.where({ id }).first();
  const inputs: IRegisterNameExtraInputs | undefined = row?.extraInputs;
  if (!inputs) throw new Error(`no row ${id}`);
  return inputs;
}

async function add(...rows: ITransaction[]): Promise<void> {
  await Repo.transactions.bulkAdd(rows);
}

const pass = () => reconcileMidenNameRegistrations({ startProcessing });

let consumeSeq = 0;
beforeEach(async () => {
  jest.clearAllMocks();
  mockNetwork = 'testnet';
  mockSupported = true;
  mockWasmReady = false;
  _resetCanonicalWalletAccountIdsForTest();
  mockEnsureSdkWasmReady.mockReset();
  mockEnsureSdkWasmReady.mockImplementation(async () => {
    mockWasmReady = true;
  });
  mockInitBridgeConfig.mockReset();
  mockInitBridgeConfig.mockResolvedValue(undefined);
  consumeSeq = 0;
  await Repo.transactions.clear();
  mockChainTip.mockResolvedValue(1100);
  mockFetchIssued.mockResolvedValue(false);
  mockFetchState.mockResolvedValue({ status: 'pending', attemptCount: 0 });
  mockFetchDomainRecordAccount.mockResolvedValue(null);
  mockFindDelivery.mockImplementation(async ({ fromBlock }) => ({ noteIds: [], scannedTo: Math.max(fromBlock, 1200) }));
  mockInitiateFromId.mockImplementation(
    async (_accountId, noteId, _delegate, _manualRetry, _dappOrigin, _entryPoint, midenNameClaim) => {
      consumeSeq += 1;
      const id = `consume-${consumeSeq}`;
      const extraInputs = midenNameClaim
        ? { midenNameClaim, midenNameClaims: { [noteId.toLowerCase()]: midenNameClaim } }
        : undefined;
      await Repo.transactions.add(consumeRow(id, noteId, ITransactionStatus.Queued, extraInputs));
      return id;
    }
  );
});

beforeEach(() => {
  setMidenNameDeployment('testnet', TESTNET_MIDEN_NAME_DEPLOYMENT);
});

describe('transition 1b: register row Unconfirmed with no verdict pending', () => {
  const unconfirmed = (label: string): ITransaction => {
    const row = registerRow(label, 'requested', ITransactionStatus.Unconfirmed);
    row.mayHaveSubmitted = true;
    return row;
  };

  it('promotes the row when its registration note landed and issued the name', async () => {
    const row = unconfirmed('alice');
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'consumed', attemptCount: 1 });
    mockFetchIssued.mockResolvedValue(true);
    await pass();
    expect(mockFetchState).toHaveBeenCalledWith('0xnote-alice');
    expect((await inputsOf(row.id)).phase).toBe('issued');
    expect((await Repo.transactions.where({ id: row.id }).first())?.status).toBe(ITransactionStatus.Completed);
  });

  it('keeps the row while the note reads unknown before the reclaim height, then seals tx-failed', async () => {
    const row = unconfirmed('alice');
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'unknown', attemptCount: 0 });
    mockChainTip.mockResolvedValue(1300);
    await pass();
    expect((await inputsOf(row.id)).phase).toBe('requested');

    mockChainTip.mockResolvedValue(1301);
    await pass();
    expect(await inputsOf(row.id)).toMatchObject({ phase: 'failed', failure: 'tx-failed' });
  });

  it('defers while the row is still awaiting a verdict', async () => {
    const row = unconfirmed('alice');
    row.submitEvidence = [
      {
        attemptId: 'a1',
        capturedAt: 1,
        source: 'stage',
        transactionId: '0x1',
        initialCommitment: '0x2',
        finalCommitment: '0x3',
        initialNonce: '4',
        outputNoteIds: ['0xnote-alice'],
        nullifiers: [],
        refBlock: 100,
        refBlockCommitment: '0x4'
      }
    ];
    await add(row);
    await pass();
    expect(mockFetchState).not.toHaveBeenCalled();
    expect((await inputsOf(row.id)).phase).toBe('requested');
  });
});

describe('transition 1: register row Failed', () => {
  it('marks a possibly submitted registration failed / tx-failed once unknown holds past the reclaim height', async () => {
    const row = registerRow('alice', 'requested', ITransactionStatus.Failed);
    row.mayHaveSubmitted = true;
    row.error = 'boom';
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'unknown', attemptCount: 0 });
    mockChainTip.mockResolvedValue(1301);
    await pass();
    expect(mockFetchState).toHaveBeenCalledWith('0xnote-alice');
    expect(mockFetchIssued).not.toHaveBeenCalled();
    expect(await inputsOf(row.id)).toMatchObject({ phase: 'failed', failure: 'tx-failed', lastError: 'boom' });
  });

  it('keeps a possibly submitted Failed row until the reclaim height while the note reads unknown', async () => {
    const row = registerRow('alice', 'requested', ITransactionStatus.Failed);
    row.mayHaveSubmitted = true;
    row.error = 'boom';
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'unknown', attemptCount: 0 });
    mockChainTip.mockResolvedValue(1300);
    await pass();
    expect(mockFetchState).toHaveBeenCalledWith('0xnote-alice');
    expect((await inputsOf(row.id)).phase).toBe('requested');

    mockFetchState.mockResolvedValue({ status: 'pending', attemptCount: 0 });
    await pass();
    expect((await inputsOf(row.id)).phase).toBe('submitted');
    expect((await Repo.transactions.where({ id: row.id }).first())?.status).toBe(ITransactionStatus.Completed);
  });

  it('seals a never submitted Failed row at once without reading the chain', async () => {
    const row = registerRow('alice', 'requested', ITransactionStatus.Failed);
    row.error = 'rejected before submit';
    await add(row);
    await pass();
    expect(mockFetchState).not.toHaveBeenCalled();
    expect(await inputsOf(row.id)).toMatchObject({ phase: 'failed', failure: 'tx-failed' });
  });

  it('defers while the row is still awaiting a verdict', async () => {
    const row = registerRow('alice', 'requested', ITransactionStatus.Failed);
    row.error = 'offscreen abort';
    row.submitEvidence = [
      {
        attemptId: 'a1',
        capturedAt: 1,
        source: 'stage',
        transactionId: '0x1',
        initialCommitment: '0x2',
        finalCommitment: '0x3',
        initialNonce: '4',
        outputNoteIds: ['0xnote-alice'],
        nullifiers: [],
        refBlock: 100,
        refBlockCommitment: '0x4'
      }
    ];
    await add(row);
    await pass();
    expect(mockFetchState).not.toHaveBeenCalled();
    expect((await inputsOf(row.id)).phase).toBe('requested');
  });

  it('seals tx-failed immediately when neverCommittedAt is set', async () => {
    const row = registerRow('alice', 'requested', ITransactionStatus.Failed);
    row.error = 'never landed';
    row.neverCommittedAt = 1234;
    await add(row);
    await pass();
    expect(mockFetchState).not.toHaveBeenCalled();
    expect(await inputsOf(row.id)).toMatchObject({ phase: 'failed', failure: 'tx-failed', lastError: 'never landed' });
  });

  it('does nothing for a Queued row', async () => {
    const row = registerRow('alice', 'requested', ITransactionStatus.Queued);
    await add(row);
    await pass();
    expect((await inputsOf(row.id)).phase).toBe('requested');
    expect(mockFetchState).not.toHaveBeenCalled();
  });

  it('promotes a Failed row whose registration note was consumed and issued on chain', async () => {
    const row = registerRow('alice', 'requested', ITransactionStatus.Failed);
    row.mayHaveSubmitted = true;
    row.error = 'offscreen abort';
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'consumed', attemptCount: 1 });
    mockFetchIssued.mockResolvedValue(true);
    await pass();
    expect(mockFetchState).toHaveBeenCalledTimes(1);
    expect((await inputsOf(row.id)).phase).toBe('issued');
    expect((await Repo.transactions.where({ id: row.id }).first())?.status).toBe(ITransactionStatus.Completed);
  });

  it('promotes a Failed row whose registration note is pending on chain to Completed + submitted', async () => {
    const row = registerRow('alice', 'requested', ITransactionStatus.Failed);
    row.mayHaveSubmitted = true;
    row.error = 'offscreen abort';
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'pending', attemptCount: 0 });
    mockChainTip.mockResolvedValue(1200);
    await pass();
    expect(mockFetchState).toHaveBeenCalledTimes(1);
    expect((await inputsOf(row.id)).phase).toBe('submitted');
    const stored = await Repo.transactions.where({ id: row.id }).first();
    expect(stored?.status).toBe(ITransactionStatus.Completed);
    expect(stored?.error).toBeUndefined();
  });

  it('seals failed / taken for a Failed row whose note is inflight past reclaimHeight even if already owned', async () => {
    const row = registerRow('alice', 'requested', ITransactionStatus.Failed);
    row.mayHaveSubmitted = true;
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'inflight', attemptCount: 1 });
    mockChainTip.mockResolvedValue(1301);
    mockFetchIssued.mockResolvedValue(true);
    mockFetchDomainRecordAccount.mockResolvedValue(ACCOUNT);
    await pass();
    expect(await inputsOf(row.id)).toMatchObject({ phase: 'failed', failure: 'taken' });
    expect((await Repo.transactions.where({ id: row.id }).first())?.status).toBe(ITransactionStatus.Completed);
  });

  it('seals discarded or taken on a Failed row with discarded note when not owned', async () => {
    const discarded = registerRow('alice', 'requested', ITransactionStatus.Failed);
    const taken = registerRow('bob', 'requested', ITransactionStatus.Failed);
    discarded.mayHaveSubmitted = true;
    taken.mayHaveSubmitted = true;
    await add(discarded, taken);
    mockFetchState.mockResolvedValue({ status: 'discarded', attemptCount: 2, lastError: 'bad' });
    mockFetchIssued.mockImplementation(async label => label === 'bob');
    mockFetchDomainRecordAccount.mockResolvedValue('mtst1someoneelse');
    await pass();
    expect(await inputsOf(discarded.id)).toMatchObject({ phase: 'failed', failure: 'discarded', lastError: 'bad' });
    expect(await inputsOf(taken.id)).toMatchObject({ phase: 'failed', failure: 'taken', lastError: 'bad' });
  });

  it('never promotes a Failed row when note is discarded or unknown even if the name is delivered or owned', async () => {
    const byOwner = registerRow('alice', 'requested', ITransactionStatus.Failed);
    const byDelivery = registerRow('bob', 'requested', ITransactionStatus.Failed);
    byOwner.mayHaveSubmitted = true;
    byDelivery.mayHaveSubmitted = true;
    byDelivery.error = 'unknown note';
    await add(byOwner, byDelivery);
    mockFetchState.mockImplementation(async noteId =>
      noteId === '0xnote-alice' ? { status: 'discarded', attemptCount: 1 } : { status: 'unknown', attemptCount: 0 }
    );
    mockFetchIssued.mockResolvedValue(true);
    mockFetchDomainRecordAccount.mockResolvedValue(ACCOUNT);
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery-bob'], scannedTo: 1200 });
    mockChainTip.mockResolvedValue(1301);
    await pass();
    expect(await inputsOf(byOwner.id)).toMatchObject({ phase: 'failed', failure: 'taken' });
    expect(await inputsOf(byDelivery.id)).toMatchObject({
      phase: 'failed',
      failure: 'tx-failed',
      lastError: 'unknown note'
    });
    expect(mockFindDelivery).not.toHaveBeenCalled();
  });
});

describe('transition 2: register note state', () => {
  it.each<MidenNamePhase>(['submitted', 'requested'])(
    'consumed and issued → issued (from %s on a Completed row)',
    async phase => {
      const row = registerRow('alice', phase);
      await add(row);
      mockFetchState.mockResolvedValue({ status: 'consumed', attemptCount: 1 });
      mockFetchIssued.mockResolvedValue(true);
      await pass();
      expect(mockFetchState).toHaveBeenCalledWith('0xnote-alice');
      expect((await inputsOf(row.id)).phase).toBe('issued');
    }
  );

  it('consumed but not issued yet → waits', async () => {
    const row = registerRow('alice', 'submitted');
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'consumed', attemptCount: 1 });
    mockFetchIssued.mockResolvedValue(false);
    await pass();
    expect((await inputsOf(row.id)).phase).toBe('submitted');
  });

  it('discarded and issued → failed / taken', async () => {
    const row = registerRow('alice', 'submitted');
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'discarded', attemptCount: 3, lastError: 'already issued' });
    mockFetchIssued.mockResolvedValue(true);
    await pass();
    expect(await inputsOf(row.id)).toMatchObject({ phase: 'failed', failure: 'taken', lastError: 'already issued' });
  });

  it('discarded and not issued → failed / discarded', async () => {
    const row = registerRow('alice', 'submitted');
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'discarded', attemptCount: 3, lastError: 'bad note' });
    await pass();
    expect(await inputsOf(row.id)).toMatchObject({ phase: 'failed', failure: 'discarded', lastError: 'bad note' });
  });

  it.each(['pending', 'inflight'] as const)(
    '%s after the reclaim height and not issued → failed / expired',
    async status => {
      const row = registerRow('alice', 'submitted');
      await add(row);
      mockFetchState.mockResolvedValue({ status, attemptCount: 0 });
      mockChainTip.mockResolvedValue(1301);
      await pass();
      expect(await inputsOf(row.id)).toMatchObject({ phase: 'failed', failure: 'expired' });
    }
  );

  it.each(['pending', 'inflight'] as const)(
    '%s after the reclaim height and issued to another → failed / taken',
    async status => {
      const row = registerRow('alice', 'submitted');
      await add(row);
      mockFetchState.mockResolvedValue({ status, attemptCount: 0 });
      mockChainTip.mockResolvedValue(1301);
      mockFetchIssued.mockResolvedValue(true);
      mockFetchDomainRecordAccount.mockResolvedValue('mtst1other');
      await pass();
      expect(await inputsOf(row.id)).toMatchObject({ phase: 'failed', failure: 'taken' });
    }
  );

  it.each(['pending', 'inflight'] as const)(
    '%s after the reclaim height and issued seals failed / taken even if delivered to this account',
    async status => {
      const row = registerRow('alice', 'submitted');
      await add(row);
      mockFetchState.mockResolvedValue({ status, attemptCount: 0 });
      mockChainTip.mockResolvedValue(1301);
      mockFetchIssued.mockResolvedValue(true);
      mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
      await pass();
      expect(await inputsOf(row.id)).toMatchObject({ phase: 'failed', failure: 'taken' });
      expect(mockFindDelivery).not.toHaveBeenCalled();
    }
  );

  it('unknown after the reclaim height never expires and waits when not issued', async () => {
    const row = registerRow('alice', 'submitted');
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'unknown', attemptCount: 0 });
    mockChainTip.mockResolvedValue(1301);
    await pass();
    expect((await inputsOf(row.id)).phase).toBe('submitted');
    expect(mockChainTip).not.toHaveBeenCalled();
  });

  it('unknown never promotes via ownership or delivery scan', async () => {
    const byOwner = registerRow('alice', 'submitted');
    const byDelivery = registerRow('bob', 'submitted');
    await add(byOwner, byDelivery);
    mockFetchState.mockResolvedValue({ status: 'unknown', attemptCount: 0 });
    mockFetchIssued.mockResolvedValue(true);
    mockFetchDomainRecordAccount.mockResolvedValue(ACCOUNT);
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery-bob'], scannedTo: 1200 });
    await pass();
    expect((await inputsOf(byOwner.id)).phase).toBe('submitted');
    expect((await inputsOf(byDelivery.id)).phase).toBe('submitted');
    expect(mockFetchIssued).not.toHaveBeenCalled();
    expect(mockFetchDomainRecordAccount).not.toHaveBeenCalled();
    expect(mockFindDelivery).not.toHaveBeenCalled();
  });

  it('pending at the reclaim height → waits', async () => {
    const row = registerRow('alice', 'submitted');
    await add(row);
    mockChainTip.mockResolvedValue(1300);
    await pass();
    expect((await inputsOf(row.id)).phase).toBe('submitted');
  });

  it('reads the chain tip one time per pass', async () => {
    await add(registerRow('alice', 'submitted'), registerRow('bob', 'submitted'));
    await pass();
    expect(mockChainTip).toHaveBeenCalledTimes(1);
  });

  it('reads the chain tip again for the next row after a failed read', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const first = registerRow('alice', 'submitted');
    const second = registerRow('bob', 'submitted');
    await add(first, second);
    mockChainTip.mockRejectedValueOnce(new Error('rpc down')).mockResolvedValueOnce(1301);
    await pass();
    expect(mockChainTip).toHaveBeenCalledTimes(2);
    const phases = [(await inputsOf(first.id)).phase, (await inputsOf(second.id)).phase];
    expect(phases.sort()).toEqual(['failed', 'submitted']);
    warn.mockRestore();
  });
});

describe('transition 3: issued → claiming', () => {
  it('queues one consume of the delivery note, tags it and starts processing', async () => {
    const row = registerRow('alice', 'issued');
    await add(row);
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });

    await pass();

    expect(mockFindDelivery).toHaveBeenCalledWith({ accountId: ACCOUNT, fromBlock: 1000, label: 'alice' });
    expect(mockInitiateFromId).toHaveBeenCalledWith(ACCOUNT, '0xdelivery', true, false, undefined, undefined, {
      label: 'alice',
      registerTxId: row.id
    });
    const inputs = await inputsOf(row.id);
    expect(inputs).toMatchObject({ phase: 'claiming', deliveryNoteId: '0xdelivery', claimTxId: 'consume-1' });
    // The scan cursor does not move past a note that the tracker claims.
    expect(inputs.deliveryScanFrom).toBeUndefined();
    const claim = await Repo.transactions.where({ id: 'consume-1' }).first();
    expect(claim?.extraInputs).toEqual({
      midenNameClaim: { label: 'alice', registerTxId: row.id },
      midenNameClaims: { '0xdelivery': { label: 'alice', registerTxId: row.id } }
    });
    expect(startProcessing).toHaveBeenCalledTimes(1);
  });

  it('is idempotent: two passes queue one consume', async () => {
    const row = registerRow('alice', 'issued');
    await add(row);
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    await pass();
    await pass();
    expect(mockInitiateFromId).toHaveBeenCalledTimes(1);
    expect((await Repo.transactions.toArray()).filter(tx => tx.type === 'consume')).toHaveLength(1);
  });

  it('retries next pass when the note is not in the local store yet', async () => {
    const row = registerRow('alice', 'issued');
    await add(row);
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    mockInitiateFromId.mockRejectedValueOnce(new Error('Note with id 0xdelivery not found'));

    await pass();
    const afterFirst = await inputsOf(row.id);
    expect(afterFirst.phase).toBe('issued');
    expect(afterFirst.deliveryScanFrom).toBeUndefined();
    expect(startProcessing).not.toHaveBeenCalled();

    await pass();
    expect(mockFindDelivery).toHaveBeenLastCalledWith({ accountId: ACCOUNT, fromBlock: 1000, label: 'alice' });
    expect((await inputsOf(row.id)).phase).toBe('claiming');
  });

  it('advances the scan cursor when the scan finds no delivery note', async () => {
    const row = registerRow('alice', 'issued');
    await add(row);
    mockFindDelivery.mockResolvedValue({ noteIds: [], scannedTo: 1200 });
    await pass();
    expect((await inputsOf(row.id)).deliveryScanFrom).toBe(1201);
    await pass();
    expect(mockFindDelivery).toHaveBeenLastCalledWith({ accountId: ACCOUNT, fromBlock: 1201, label: 'alice' });
  });

  it('skips a note that a consume row of an other register row has', async () => {
    const row = registerRow('alice', 'issued');
    await add(
      row,
      consumeRow('done', '0xold', ITransactionStatus.Completed, {
        midenNameClaim: { label: 'alice', registerTxId: 'r-old' }
      }),
      consumeRow('theirs', '0xbob', ITransactionStatus.Queued, { midenNameClaim: { label: 'bob', registerTxId: 'r2' } })
    );
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xold', '0xbob', '0xnew'], scannedTo: 1200 });
    await pass();
    expect(mockInitiateFromId).toHaveBeenCalledTimes(1);
    expect(mockInitiateFromId).toHaveBeenCalledWith(ACCOUNT, '0xnew', true, false, undefined, undefined, {
      label: 'alice',
      registerTxId: row.id
    });
  });

  it('does not count a Failed consume row as a claim', async () => {
    const row = registerRow('alice', 'issued');
    await add(row, consumeRow('failed-1', '0xdelivery', ITransactionStatus.Failed));
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    await pass();
    expect(mockInitiateFromId).toHaveBeenCalledWith(ACCOUNT, '0xdelivery', true, false, undefined, undefined, {
      label: 'alice',
      registerTxId: row.id
    });
    expect((await inputsOf(row.id)).claimTxId).toBe('consume-1');
  });

  it('does not link a Failed row that the retry backoff gives back', async () => {
    const row = registerRow('alice', 'issued');
    await add(row, consumeRow('failed-1', '0xdelivery', ITransactionStatus.Failed));
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    mockInitiateFromId.mockResolvedValueOnce('failed-1');
    await pass();
    expect((await inputsOf(row.id)).phase).toBe('issued');
    expect(startProcessing).not.toHaveBeenCalled();
  });

  it('adopts a live consume row that is already tagged for this registration', async () => {
    const row = registerRow('alice', 'issued');
    await add(
      row,
      consumeRow('mine', '0xdelivery', ITransactionStatus.Queued, {
        midenNameClaim: { label: 'alice', registerTxId: row.id }
      })
    );
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    await pass();
    expect(mockInitiateFromId).not.toHaveBeenCalled();
    expect(await inputsOf(row.id)).toMatchObject({ phase: 'claiming', claimTxId: 'mine' });
  });

  it('adopts a Completed consume row already tagged for this registration straight to owned', async () => {
    const row = registerRow('alice', 'issued');
    await add(
      row,
      consumeRow('mine-done', '0xdelivery', ITransactionStatus.Completed, {
        midenNameClaim: { label: 'alice', registerTxId: row.id }
      })
    );
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    await pass();
    expect(mockInitiateFromId).not.toHaveBeenCalled();
    expect(startProcessing).not.toHaveBeenCalled();
    expect(await inputsOf(row.id)).toMatchObject({
      phase: 'owned',
      deliveryNoteId: '0xdelivery',
      claimTxId: 'mine-done'
    });
  });

  it('prefers the Completed tagged consume over a live one of the same note', async () => {
    const row = registerRow('alice', 'issued');
    await add(
      row,
      consumeRow('mine-queued', '0xdelivery', ITransactionStatus.Queued, {
        midenNameClaim: { label: 'alice', registerTxId: row.id }
      }),
      consumeRow('mine-done', '0xdelivery', ITransactionStatus.Completed, {
        midenNameClaim: { label: 'alice', registerTxId: row.id }
      })
    );
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    await pass();
    expect(mockInitiateFromId).not.toHaveBeenCalled();
    expect(startProcessing).not.toHaveBeenCalled();
    expect(await inputsOf(row.id)).toMatchObject({
      phase: 'owned',
      deliveryNoteId: '0xdelivery',
      claimTxId: 'mine-done'
    });
  });

  it('asks the scan for the notes of its own label, so two registrations get their own notes', async () => {
    const alice = registerRow('alice', 'issued');
    const bob = registerRow('bob', 'issued');
    await add(alice, bob);
    // The registry delivered bob's note first. The scan matches notes by label.
    mockFindDelivery.mockImplementation(async ({ label }) => ({
      noteIds: [label === 'alice' ? '0xd-alice' : '0xd-bob'],
      scannedTo: 1200
    }));
    await pass();
    expect(mockFindDelivery).toHaveBeenCalledWith({ accountId: ACCOUNT, fromBlock: 1000, label: 'alice' });
    expect(mockFindDelivery).toHaveBeenCalledWith({ accountId: ACCOUNT, fromBlock: 1000, label: 'bob' });
    expect((await inputsOf(alice.id)).deliveryNoteId).toBe('0xd-alice');
    expect((await inputsOf(bob.id)).deliveryNoteId).toBe('0xd-bob');
  });

  it('adopts a live untagged consume of the name note (the tag write was lost)', async () => {
    const row = registerRow('alice', 'issued');
    await add(row, consumeRow('manual', '0xdelivery', ITransactionStatus.GeneratingTransaction));
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    await pass();
    expect(mockInitiateFromId).not.toHaveBeenCalled();
    expect(await inputsOf(row.id)).toMatchObject({
      phase: 'claiming',
      deliveryNoteId: '0xdelivery',
      claimTxId: 'manual'
    });
    const claim = await Repo.transactions.where({ id: 'manual' }).first();
    expect(claim?.extraInputs).toEqual({
      midenNameClaim: { label: 'alice', registerTxId: row.id },
      midenNameClaims: { '0xdelivery': { label: 'alice', registerTxId: row.id } }
    });
    expect(startProcessing).toHaveBeenCalledTimes(1);
  });

  it('adopts a Completed untagged consume of the name note: owned, no new consume', async () => {
    const row = registerRow('alice', 'issued');
    await add(row, consumeRow('lost-tag', '0xdelivery', ITransactionStatus.Completed));
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    await pass();
    expect(mockInitiateFromId).not.toHaveBeenCalled();
    expect(startProcessing).not.toHaveBeenCalled();
    expect(await inputsOf(row.id)).toMatchObject({
      phase: 'owned',
      deliveryNoteId: '0xdelivery',
      claimTxId: 'lost-tag'
    });
    const claim = await Repo.transactions.where({ id: 'lost-tag' }).first();
    expect(claim?.extraInputs).toEqual({
      midenNameClaim: { label: 'alice', registerTxId: row.id },
      midenNameClaims: { '0xdelivery': { label: 'alice', registerTxId: row.id } }
    });
  });

  it('prefers the Completed untagged consume over a live one of the same note', async () => {
    const row = registerRow('alice', 'issued');
    await add(
      row,
      consumeRow('retry', '0xdelivery', ITransactionStatus.Queued),
      consumeRow('lost-tag', '0xdelivery', ITransactionStatus.Completed)
    );
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    await pass();
    expect(await inputsOf(row.id)).toMatchObject({ phase: 'owned', claimTxId: 'lost-tag' });
  });
});

describe('transition 3: waits and errors', () => {
  it('logs an other queue error and stays issued', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const row = registerRow('alice', 'issued');
    await add(row);
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    mockInitiateFromId.mockRejectedValueOnce(new Error('locked'));
    await pass();
    expect((await inputsOf(row.id)).phase).toBe('issued');
    expect(warn).toHaveBeenCalledWith(
      '[miden-name] could not queue the claim',
      expect.objectContaining({ txId: row.id, noteId: '0xdelivery' })
    );
    warn.mockRestore();
  });

  it('claiming with no claim row → issued with a missing-row error', async () => {
    const row = registerRow('alice', 'claiming');
    await add(row);
    await pass();
    expect(await inputsOf(row.id)).toMatchObject({ phase: 'issued', lastError: 'The claim transaction is missing' });
  });
});

describe('transition 4: claiming', () => {
  it('claim row Completed → owned', async () => {
    const row = registerRow('alice', 'claiming', ITransactionStatus.Completed, { claimTxId: 'c1' });
    await add(row, consumeRow('c1', '0xdelivery', ITransactionStatus.Completed));
    await pass();
    expect((await inputsOf(row.id)).phase).toBe('owned');
  });

  it('claim row Failed → issued with lastError', async () => {
    const row = registerRow('alice', 'claiming', ITransactionStatus.Completed, { claimTxId: 'c1' });
    const claim = consumeRow('c1', '0xdelivery', ITransactionStatus.Failed);
    claim.error = 'prover down';
    await add(row, claim);
    await pass();
    expect(await inputsOf(row.id)).toMatchObject({ phase: 'issued', lastError: 'prover down' });
  });

  it('claim row in progress → waits', async () => {
    const row = registerRow('alice', 'claiming', ITransactionStatus.Completed, { claimTxId: 'c1' });
    await add(row, consumeRow('c1', '0xdelivery', ITransactionStatus.GeneratingTransaction));
    await pass();
    expect((await inputsOf(row.id)).phase).toBe('claiming');
  });
});

describe('row selection and isolation', () => {
  it('queries Repo.transactions via the type index and ignores unrelated send rows', async () => {
    const sendRow: ITransaction = {
      id: 'send-1',
      type: 'send',
      accountId: ACCOUNT,
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: 'SEND'
    };
    const regRow = registerRow('alice', 'submitted');
    await add(sendRow, regRow);
    mockFetchState.mockResolvedValue({ status: 'consumed', attemptCount: 1 });
    mockFetchIssued.mockResolvedValue(true);

    const whereSpy = jest.spyOn(Repo.transactions, 'where');
    const filterSpy = jest.spyOn(Repo.transactions, 'filter');
    try {
      await pass();
      expect(whereSpy).toHaveBeenCalledWith('type');
      expect(filterSpy).not.toHaveBeenCalled();
    } finally {
      whereSpy.mockRestore();
      filterSpy.mockRestore();
    }

    expect(mockFetchState).toHaveBeenCalledTimes(1);
    expect(mockFetchState).toHaveBeenCalledWith('0xnote-alice');
    expect((await inputsOf(regRow.id)).phase).toBe('issued');
    expect((await Repo.transactions.where({ id: 'send-1' }).first())?.type).toBe('send');
  });

  it('ignores backup, wrong-network and terminal rows', async () => {
    const backup = registerRow('backup', 'submitted');
    backup.restoredFromBackup = true;
    const devnet = registerRow('devnet', 'submitted', ITransactionStatus.Completed, { network: 'devnet' });
    await add(backup, devnet, registerRow('owned', 'owned'), registerRow('failed', 'failed'));
    await pass();
    expect(mockFetchState).not.toHaveBeenCalled();
    expect(mockFindDelivery).not.toHaveBeenCalled();
  });

  it('does nothing when the network is not supported', async () => {
    mockSupported = false;
    await add(registerRow('alice', 'submitted'));
    await pass();
    expect(mockFetchState).not.toHaveBeenCalled();
  });

  it('continues with the next row when one row throws', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bad = registerRow('bad', 'submitted');
    const good = registerRow('good', 'submitted');
    await add(bad, good);
    mockFetchState.mockImplementation(async noteId => {
      if (noteId === '0xnote-bad') throw new Error('rpc down');
      return { status: 'consumed', attemptCount: 1 };
    });
    mockFetchIssued.mockResolvedValue(true);

    await pass();

    expect((await inputsOf(bad.id)).phase).toBe('submitted');
    expect((await inputsOf(good.id)).phase).toBe('issued');
    expect(warn).toHaveBeenCalledWith('[miden-name] tracker step failed', expect.objectContaining({ txId: bad.id }));
    warn.mockRestore();
  });
});

describe('C-2 regression guards', () => {
  it('seals a pre-submit Failed row as tx-failed without querying chain state or promoting', async () => {
    const row = registerRow('alice', 'requested', ITransactionStatus.Failed);
    row.error = 'MidenNameTakenError';
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'unknown', attemptCount: 0 });
    mockFetchIssued.mockResolvedValue(true);
    mockFetchDomainRecordAccount.mockResolvedValue(ACCOUNT);
    await pass();
    expect(mockFetchState).not.toHaveBeenCalled();
    expect(await inputsOf(row.id)).toMatchObject({
      phase: 'failed',
      failure: 'tx-failed',
      lastError: 'MidenNameTakenError'
    });
  });

  it('never promotes a discarded or expired registration even when the account owns the name', async () => {
    const discarded = registerRow('alice', 'submitted');
    const expired = registerRow('bob', 'submitted');
    await add(discarded, expired);
    mockFetchState.mockImplementation(async noteId =>
      noteId === '0xnote-alice' ? { status: 'discarded', attemptCount: 1 } : { status: 'pending', attemptCount: 0 }
    );
    mockChainTip.mockResolvedValue(1301);
    mockFetchIssued.mockResolvedValue(true);
    mockFetchDomainRecordAccount.mockResolvedValue(ACCOUNT);
    await pass();
    expect(await inputsOf(discarded.id)).toMatchObject({ phase: 'failed', failure: 'taken' });
    expect(await inputsOf(expired.id)).toMatchObject({ phase: 'failed', failure: 'taken' });
  });

  it('checkRegisterNote consumed fails taken on foreign owner and expired when unissued past reclaimHeight', async () => {
    const taken = registerRow('alice', 'submitted');
    const expired = registerRow('bob', 'submitted');
    await add(taken, expired);
    mockFetchState.mockResolvedValue({ status: 'consumed', attemptCount: 1 });
    mockFetchIssued.mockImplementation(async label => label === 'alice');
    mockFetchDomainRecordAccount.mockResolvedValue('mtst1someoneelse');
    mockChainTip.mockResolvedValue(1301);
    await pass();
    expect(await inputsOf(taken.id)).toMatchObject({ phase: 'failed', failure: 'taken' });
    expect(await inputsOf(expired.id)).toMatchObject({ phase: 'failed', failure: 'expired' });
  });

  it('defers claiming while a Failed consume row is still awaiting a node verdict', async () => {
    const row = registerRow('alice', 'claiming', ITransactionStatus.Completed, {
      deliveryNoteId: '0xdelivery',
      claimTxId: 'c-verdict'
    });
    const claim = consumeRow('c-verdict', '0xdelivery', ITransactionStatus.Failed);
    claim.submitEvidence = [
      {
        attemptId: 'a1',
        capturedAt: 1,
        source: 'stage',
        transactionId: '0x1',
        initialCommitment: '0x2',
        finalCommitment: '0x3',
        initialNonce: '4',
        outputNoteIds: [],
        nullifiers: [],
        refBlock: 100,
        refBlockCommitment: '0x4'
      }
    ];
    await add(row, claim);
    await pass();
    expect((await inputsOf(row.id)).phase).toBe('claiming');
  });

  it('recovers a failed registration from its completed claim without starting another claim', async () => {
    const row = registerRow('alice', 'failed', ITransactionStatus.Completed, {
      failure: 'claim-failed',
      lastError: 'interrupted',
      deliveryNoteId: '0xdelivery',
      claimTxId: 'c-done',
      claimAttempts: 3
    });
    const link = { label: 'Alice.miden', registerTxId: row.id };
    await add(
      row,
      consumeRow('c-done', '0xdelivery', ITransactionStatus.Completed, {
        midenNameClaim: link,
        midenNameClaims: { '0xdelivery': link }
      })
    );

    await pass();

    const inputs = await inputsOf(row.id);
    expect(inputs).toMatchObject({ phase: 'owned', claimAttempts: 3, claimTxId: 'c-done' });
    expect(inputs).not.toHaveProperty('failure');
    expect(inputs).not.toHaveProperty('lastError');
    expect(mockChainTip).not.toHaveBeenCalled();
    expect(mockFindDelivery).not.toHaveBeenCalled();
    expect(mockFetchState).not.toHaveBeenCalled();
    expect(mockInitiateFromId).not.toHaveBeenCalled();
    expect(startProcessing).not.toHaveBeenCalled();
  });

  it('caps repeated claim failures and settles to failed / claim-failed', async () => {
    const row = registerRow('alice', 'claiming', ITransactionStatus.Completed, {
      deliveryNoteId: '0xdelivery',
      claimTxId: 'c1'
    });
    const c1 = consumeRow('c1', '0xdelivery', ITransactionStatus.Failed);
    c1.error = 'prover down';
    await add(row, c1);
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });

    await pass();
    expect((await inputsOf(row.id)).phase).toBe('issued');

    await pass();
    expect((await inputsOf(row.id)).phase).toBe('claiming');
    await Repo.transactions.where({ id: 'consume-1' }).modify(tx => {
      tx.status = ITransactionStatus.Failed;
      tx.error = 'prover down 2';
    });
    await pass();
    await pass();
    await Repo.transactions.where({ id: 'consume-2' }).modify(tx => {
      tx.status = ITransactionStatus.Failed;
      tx.error = 'prover down 3';
    });
    await pass();
    expect(await inputsOf(row.id)).toMatchObject({
      phase: 'failed',
      failure: 'claim-failed',
      claimAttempts: 3,
      lastError: 'prover down 3'
    });
  });

  it('seals consumed registration as failed / taken when a sibling row already owns or claims the label', async () => {
    const sibling = registerRow('alice', 'claiming');
    const duplicate = registerRow('alice', 'submitted');
    await add(sibling, duplicate);
    mockFetchState.mockResolvedValue({ status: 'consumed', attemptCount: 1 });
    mockFetchIssued.mockResolvedValue(true);
    mockFetchDomainRecordAccount.mockResolvedValue(ACCOUNT);
    await pass();
    expect(await inputsOf(duplicate.id)).toMatchObject({ phase: 'failed', failure: 'taken' });
  });

  it('adopts multiple delivery notes inside one batch consume row via midenNameClaims', async () => {
    const alice = registerRow('alice', 'issued');
    const bob = registerRow('bob', 'issued');
    const batch: ITransaction = {
      id: 'batch-1',
      type: 'consume',
      accountId: ACCOUNT,
      noteId: '0xD-Alice',
      noteIds: ['0xD-Alice', '0xD-Bob'],
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: 'RECEIVE'
    };
    await add(alice, bob, batch);
    mockFindDelivery.mockImplementation(async ({ label }) => ({
      noteIds: [label === 'alice' ? '0xD-Alice' : '0xD-Bob'],
      scannedTo: 1200
    }));
    await pass();
    expect(mockInitiateFromId).not.toHaveBeenCalled();
    expect(await inputsOf(alice.id)).toMatchObject({
      phase: 'owned',
      deliveryNoteId: '0xD-Alice',
      claimTxId: 'batch-1'
    });
    expect(await inputsOf(bob.id)).toMatchObject({
      phase: 'owned',
      deliveryNoteId: '0xD-Bob',
      claimTxId: 'batch-1'
    });
    const storedBatch = await Repo.transactions.where({ id: 'batch-1' }).first();
    expect(storedBatch?.extraInputs).toEqual({
      midenNameClaims: {
        '0xd-alice': { label: 'alice', registerTxId: alice.id },
        '0xd-bob': { label: 'bob', registerTxId: bob.id }
      }
    });
  });

  it('shortcuts straight to owned when startClaim encounters an already-Completed consume row', async () => {
    const row = registerRow('alice', 'issued');
    await add(row);
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    mockInitiateFromId.mockImplementationOnce(async (_acc, noteId, _del, _manual, _origin, _ep, claim) => {
      await Repo.transactions.add(
        consumeRow('done-claim', noteId, ITransactionStatus.Completed, {
          midenNameClaim: claim,
          midenNameClaims: { [noteId.toLowerCase()]: claim }
        })
      );
      return 'done-claim';
    });
    await pass();
    expect(startProcessing).not.toHaveBeenCalled();
    expect(await inputsOf(row.id)).toMatchObject({
      phase: 'owned',
      deliveryNoteId: '0xdelivery',
      claimTxId: 'done-claim'
    });
  });

  it('treats a Failed consume row awaiting verdict as live in deliveryNoteState', async () => {
    const row = registerRow('alice', 'issued');
    const claim = consumeRow('c-verdict', '0xdelivery', ITransactionStatus.Failed);
    claim.submitEvidence = [
      {
        attemptId: 'a1',
        capturedAt: 1,
        source: 'stage',
        transactionId: '0x1',
        initialCommitment: '0x2',
        finalCommitment: '0x3',
        initialNonce: '4',
        outputNoteIds: [],
        nullifiers: [],
        refBlock: 100,
        refBlockCommitment: '0x4'
      }
    ];
    await add(row, claim);
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    await pass();
    expect(mockInitiateFromId).not.toHaveBeenCalled();
    expect(await inputsOf(row.id)).toMatchObject({
      phase: 'claiming',
      deliveryNoteId: '0xdelivery',
      claimTxId: 'c-verdict'
    });
  });

  it('reuses persisted deliveryNoteId without rescanning and falls back to scan if settled by another row', async () => {
    const reused = registerRow('alice', 'issued', ITransactionStatus.Completed, {
      deliveryNoteId: '0xknown-delivery'
    });
    await add(reused);
    await pass();
    expect(mockFindDelivery).not.toHaveBeenCalled();
    expect(mockInitiateFromId).toHaveBeenCalledWith(ACCOUNT, '0xknown-delivery', true, false, undefined, undefined, {
      label: 'alice',
      registerTxId: reused.id
    });

    const settledRow = registerRow('bob', 'issued', ITransactionStatus.Completed, {
      deliveryNoteId: '0xsettled-note'
    });
    await add(
      settledRow,
      consumeRow('other-claim', '0xsettled-note', ITransactionStatus.Queued, {
        midenNameClaim: { label: 'bob', registerTxId: 'other-reg' }
      })
    );
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xsettled-note', '0xfresh-bob'], scannedTo: 1200 });
    await pass();
    expect(mockFindDelivery).toHaveBeenCalledWith({ accountId: ACCOUNT, fromBlock: 1000, label: 'bob' });
    expect(await inputsOf(settledRow.id)).toMatchObject({
      phase: 'claiming',
      deliveryNoteId: '0xfresh-bob'
    });
  });
});

describe('deployment rotation during a tracker pass', () => {
  const replacement = {
    enabled: true,
    registryAccountIdHex: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    paymentFaucetIdHex: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    registryCreationBlock: 1
  };

  function rotateDeployment(): void {
    setMidenNameDeployment('testnet', replacement);
  }

  async function passAndRestoreDeployment(): Promise<void> {
    try {
      await pass();
    } finally {
      setMidenNameDeployment('testnet', TESTNET_MIDEN_NAME_DEPLOYMENT);
    }
  }

  type RegistrationCollection = ReturnType<typeof Repo.transactions.where>;

  function watchRegistrationQueries(wrap: (collection: RegistrationCollection, queryNumber: number) => void) {
    const where = Repo.transactions.where.bind(Repo.transactions);
    let queryCount = 0;
    return jest.spyOn(Repo.transactions, 'where').mockImplementation(query => {
      const clause = where(query);
      if (typeof query !== 'string' || query !== 'type') return clause;
      const queryNumber = ++queryCount;
      const equals = Reflect.get(clause, 'equals');
      Object.defineProperty(clause, 'equals', {
        value: (value: string) => {
          const collection: RegistrationCollection = Reflect.apply(equals, clause, [value]);
          wrap(collection, queryNumber);
          return collection;
        }
      });
      return clause;
    });
  }

  function watchClaimReads(claimId: string, rotateOnRead: number) {
    const where = Repo.transactions.where.bind(Repo.transactions);
    let reads = 0;
    const spy = jest.spyOn(Repo.transactions, 'where').mockImplementation(query => {
      const collection = where(query);
      if (typeof query === 'object' && query.id === claimId) {
        const first = collection.first.bind(collection);
        Object.defineProperty(collection, 'first', {
          value: () =>
            first().then(row => {
              reads += 1;
              if (reads === rotateOnRead) rotateDeployment();
              return row;
            })
        });
      }
      return collection;
    });
    return { spy, readCount: () => reads };
  }

  it('uses the captured deployment for the opening filter and sibling query', async () => {
    const alice = registerRow('alice', 'submitted');
    const carol = registerRow('carol', 'submitted');
    const bob = registerRow('alice', 'owned');
    for (const row of [carol, bob]) {
      row.faucetId = replacement.paymentFaucetIdHex;
      row.secondaryAccountId = replacement.registryAccountIdHex;
    }
    await add(alice, carol, bob);
    mockFetchState.mockResolvedValue({ status: 'consumed', attemptCount: 1 });
    mockFetchIssued.mockResolvedValue(true);
    mockFetchDomainRecordAccount.mockResolvedValue(ACCOUNT);

    const whereSpy = watchRegistrationQueries(collection => {
      const filter = collection.filter.bind(collection);
      collection.filter = (predicate: (row: ITransaction) => boolean) =>
        filter(row => {
          rotateDeployment();
          try {
            return predicate(row);
          } finally {
            setMidenNameDeployment('testnet', TESTNET_MIDEN_NAME_DEPLOYMENT);
          }
        });
    });
    try {
      await passAndRestoreDeployment();
    } finally {
      whereSpy.mockRestore();
    }

    expect((await inputsOf(alice.id)).phase).toBe('issued');
    expect((await inputsOf(carol.id)).phase).toBe('submitted');
    expect((await inputsOf(bob.id)).phase).toBe('owned');
  });

  it.each<['discarded' | 'pending', number]>([
    ['discarded', 1100],
    ['pending', 1301]
  ])('keeps a %s registration submitted when the deployment changes during the issued lookup', async (status, tip) => {
    const row = registerRow('alice', 'submitted');
    await add(row);
    mockFetchState.mockResolvedValue({ status, attemptCount: 1 });
    mockChainTip.mockResolvedValue(tip);
    mockFetchIssued.mockImplementation(async () => {
      rotateDeployment();
      return false;
    });

    await passAndRestoreDeployment();

    expect(mockFetchIssued).toHaveBeenCalledWith('alice');
    expect((await inputsOf(row.id)).phase).toBe('submitted');
  });

  it('does not promote a failed registration when the deployment changes during the note state read', async () => {
    const row = registerRow('alice', 'requested', ITransactionStatus.Failed);
    row.mayHaveSubmitted = true;
    await add(row);
    mockFetchState.mockImplementation(async () => {
      rotateDeployment();
      return { status: 'consumed', attemptCount: 1 };
    });

    await passAndRestoreDeployment();

    expect((await Repo.transactions.where({ id: row.id }).first())?.status).toBe(ITransactionStatus.Failed);
    expect((await inputsOf(row.id)).phase).toBe('requested');
  });

  it('does not advance the delivery cursor when the deployment changes during the delivery scan', async () => {
    const row = registerRow('alice', 'issued');
    await add(row);
    mockFindDelivery.mockImplementation(async () => {
      rotateDeployment();
      return { noteIds: [], scannedTo: 1200 };
    });

    await passAndRestoreDeployment();

    const inputs = await inputsOf(row.id);
    expect(inputs.deliveryScanFrom).toBeUndefined();
    expect(inputs.phase).toBe('issued');
  });

  it('does not mark the registration claiming when the deployment changes while queuing a consume', async () => {
    const row = registerRow('alice', 'issued');
    await add(row);
    mockFindDelivery.mockResolvedValue({ noteIds: ['0xdelivery'], scannedTo: 1200 });
    const initiate = mockInitiateFromId.getMockImplementation();
    if (!initiate) throw new Error('no default consume fixture');
    mockInitiateFromId.mockImplementation((...args) => {
      rotateDeployment();
      return initiate(...args);
    });

    await passAndRestoreDeployment();

    expect((await Repo.transactions.where({ id: 'consume-1' }).first())?.type).toBe('consume');
    expect((await inputsOf(row.id)).phase).toBe('issued');
    expect(startProcessing).not.toHaveBeenCalled();
  });

  it('keeps the registration claiming when the deployment changes after the claim read', async () => {
    const row = registerRow('alice', 'claiming', ITransactionStatus.Completed, {
      deliveryNoteId: '0xdelivery',
      claimTxId: 'c1'
    });
    await add(row, consumeRow('c1', '0xdelivery', ITransactionStatus.Completed));
    const { spy, readCount } = watchClaimReads('c1', 1);
    try {
      await passAndRestoreDeployment();
    } finally {
      spy.mockRestore();
    }

    expect(readCount()).toBe(1);
    expect((await inputsOf(row.id)).phase).toBe('claiming');
  });

  it.each<[string, number]>([
    ['the recovery read', 1],
    ['the bind read', 2]
  ])('does not recover a failed registration when the deployment changes after %s', async (_, rotateOnRead) => {
    const row = registerRow('alice', 'failed', ITransactionStatus.Completed, {
      failure: 'claim-failed',
      lastError: 'interrupted',
      deliveryNoteId: '0xdelivery',
      claimTxId: 'c-done',
      claimAttempts: 3
    });
    const link = { label: 'Alice.miden', registerTxId: row.id };
    await add(
      row,
      consumeRow('c-done', '0xdelivery', ITransactionStatus.Completed, {
        midenNameClaim: link,
        midenNameClaims: { '0xdelivery': link }
      })
    );
    const { spy, readCount } = watchClaimReads('c-done', rotateOnRead);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await passAndRestoreDeployment();
      expect(readCount()).toBe(rotateOnRead);
      expect(await inputsOf(row.id)).toMatchObject({ phase: 'failed', failure: 'claim-failed' });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  it('does not mark the registration issued when the deployment changes during the owner lookup', async () => {
    const row = registerRow('alice', 'submitted');
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'consumed', attemptCount: 1 });
    mockFetchIssued.mockResolvedValue(true);
    mockFetchDomainRecordAccount.mockImplementation(async () => {
      rotateDeployment();
      return ACCOUNT;
    });

    await passAndRestoreDeployment();

    expect((await inputsOf(row.id)).phase).toBe('submitted');
  });

  it('does not mark the registration issued when the deployment changes during the sibling query', async () => {
    const row = registerRow('alice', 'submitted');
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'consumed', attemptCount: 1 });
    mockFetchIssued.mockResolvedValue(true);
    mockFetchDomainRecordAccount.mockResolvedValue(ACCOUNT);

    const whereSpy = watchRegistrationQueries((collection, queryNumber) => {
      if (queryNumber !== 2) return;
      const toArray = collection.toArray.bind(collection);
      Object.defineProperty(collection, 'toArray', {
        value: () => {
          rotateDeployment();
          return toArray();
        }
      });
    });
    try {
      await passAndRestoreDeployment();
    } finally {
      whereSpy.mockRestore();
    }

    expect((await inputsOf(row.id)).phase).toBe('submitted');
  });

  it('hydrates bridge config and awaits WASM readiness on cold threads before reconciling bech32 rows', async () => {
    setMidenNameDeployment('testnet', undefined);
    mockInitBridgeConfig.mockImplementationOnce(async () => {
      setMidenNameDeployment('testnet', TESTNET_MIDEN_NAME_DEPLOYMENT);
    });
    const row = registerRow('alice', 'submitted');
    await add(row);
    mockFetchState.mockResolvedValue({ status: 'consumed', attemptCount: 1 });
    mockFetchIssued.mockResolvedValue(true);
    mockFetchDomainRecordAccount.mockResolvedValue(ACCOUNT);

    await passAndRestoreDeployment();

    expect(mockInitBridgeConfig).toHaveBeenCalledTimes(1);
    expect(mockEnsureSdkWasmReady).toHaveBeenCalledTimes(1);
    expect((await inputsOf(row.id)).phase).toBe('issued');
  });

  it('skips rows when deployment scope changes while awaiting WASM readiness', async () => {
    const row = registerRow('alice', 'submitted');
    await add(row);
    mockEnsureSdkWasmReady.mockImplementationOnce(async () => {
      rotateDeployment();
      mockWasmReady = true;
    });

    await passAndRestoreDeployment();

    expect(mockFetchState).not.toHaveBeenCalled();
    expect((await inputsOf(row.id)).phase).toBe('submitted');
  });
});
