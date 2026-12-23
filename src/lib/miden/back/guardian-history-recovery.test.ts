import {
  GuardianHttpClient,
  GuardianHttpError,
  type DeltaObject,
  type HistoryEntry,
  type HistoryPage
} from '@openzeppelin/guardian-client';

import { badgesFromHistory } from 'lib/badges/backfill';
import { reportGuardianNoteRecoveryProgress } from 'lib/guardian-note-recovery-progress';
import { fetchFromStorage, putToStorage } from 'lib/miden/front/storage';
import type { WalletAccount } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import { ITransactionStatus } from '../db/types';
import { resolveGuardianEndpoint } from '../guardian/account';
import { GUARDIAN_HISTORY_VERSION, type GuardianHistoryCheckpoint, historyCheckpointId } from '../guardian/history';
import {
  clearGuardianHistoryCheckpoints,
  readGuardianHistoryState,
  saveGuardianHistoryCheckpoint
} from '../guardian/history-storage';
import { exportDb, importDb, transactions } from '../repo';
import {
  classifyHistoryFailure,
  forgetUnsupportedHistorySources,
  GUARDIAN_HISTORY_PROGRESS_REFRESH_MS,
  hasFailedGuardianHistory,
  MAX_HISTORY_CURSOR_LENGTH,
  MAX_HISTORY_ENTRIES_PER_SOURCE,
  MAX_HISTORY_SEEN_CURSORS,
  recoverGuardianHistory,
  terminalGuardianHistoryGeneration
} from './guardian-history-recovery';
import { midenClientProxy } from './miden-client-proxy';
import { OperationAbortedError } from './offscreen-codec';
import {
  GuardianHistoryDataError,
  GuardianHistoryFeeLookupError,
  GuardianHistoryFeeUnavailableError
} from '../guardian/history-errors';
import type { GuardianHistoryNote } from '../sdk/guardian-history';
import { WasmClientPoisonedError } from '../sdk/wasm-client-poison';
import { recoveredSwapOrderRef } from '../swap/recovered-order';
import { currentGuardianWriteGeneration, retireGuardianWritesForEndpointChange } from '../sync-backoff';

jest.mock('@openzeppelin/guardian-client', () => ({
  GuardianHttpClient: class {
    getDeltaHistory = jest.fn();
    getDelta = jest.fn();
  },
  GuardianHttpError: class extends Error {
    code: string | null;
    constructor(
      public status: number,
      public statusText: string,
      public body: string
    ) {
      super(body);
      this.code = body === 'account_not_found' || body === 'authentication_replay' ? body : null;
    }
  }
}));
jest.mock('lib/miden/front/storage', () => {
  const values = new Map<string, object | string>();
  return {
    inStorageTurn:
      jest.requireActual<typeof import('lib/miden/front/storage')>('lib/miden/front/storage').inStorageTurn,
    fetchFromStorage: async (key: string) => values.get(key) ?? null,
    putToStorage: async (key: string, value: object | string) => {
      values.set(key, value);
    }
  };
});
jest.mock('lib/guardian-note-recovery-progress', () => ({ reportGuardianNoteRecoveryProgress: jest.fn() }));
// The network's operators; a test may replace a network's list and restore it.
const mockNetworkGuardianEndpoints = new Map<string, string[]>([['testnet', ['https://one/', 'https://two']]]);
jest.mock('lib/miden-chain/constants', () => ({
  getGuardianEndpointsForNetwork: (network: string) => mockNetworkGuardianEndpoints.get(network) ?? []
}));
// The pass hydrates the config document before it reads the network's operators.
const mockInitBridgeConfig = jest.fn(async () => undefined);
jest.mock('lib/remote-config/runtime', () => ({ initBridgeConfig: () => mockInitBridgeConfig() }));
let mockEffectiveNetwork = 'testnet';
const mockProvenBadgeNetwork = jest.fn<string | undefined, []>(() => 'testnet');
let mockEndpointState: { override: { rpcUrl: string } | null; feeFaucetId: string | undefined } | undefined;
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => mockEffectiveNetwork,
  provenBadgeNetwork: () => mockProvenBadgeNetwork(),
  getEndpointState: () => mockEndpointState ?? { override: null, feeFaucetId: undefined },
  sameEndpointState: (
    a: { override: { rpcUrl: string } | null; feeFaucetId: string | undefined },
    b: { override: { rpcUrl: string } | null; feeFaucetId: string | undefined }
  ) => a.feeFaucetId === b.feeFaucetId && a.override?.rpcUrl === b.override?.rpcUrl
}));
// The node a terminal fee answer came from: the effective RPC URL and network name.
let mockFeeScope = 'rpc-a|testnet';
jest.mock('lib/miden-chain/native-asset', () => ({ cacheScope: () => mockFeeScope }));
jest.mock('../guardian/history-storage', () => {
  const actual = jest.requireActual('../guardian/history-storage');
  return { ...actual, saveGuardianHistoryCheckpoint: jest.fn(actual.saveGuardianHistoryCheckpoint) };
});
jest.mock('lib/miden/guardian/account', () => ({ resolveGuardianEndpoint: jest.fn(() => 'https://one') }));
jest.mock('lib/miden/sdk/helpers', () => ({
  __esModule: true,
  ...jest.requireActual('lib/miden/sdk/helpers'),
  canonicalWalletAccountId: (id: string) => id
}));
jest.mock('./miden-client-proxy', () => ({
  midenClientProxy: {
    decodeGuardianHistoryWithP2ideCandidates: jest.fn(),
    importGuardianHistoryP2ideNoteCandidates: jest.fn(async () => undefined),
    getGuardianResultCommitment: jest.fn()
  }
}));

const account: WalletAccount = {
  publicKey: 'account',
  name: 'account',
  isPublic: false,
  type: WalletType.Guardian,
  hdIndex: 0,
  authScheme: 'ecdsa',
  coldPublicKey: 'cold'
};
const timestamp = '2026-08-01T00:00:00Z';
const entry = (nonce: number): HistoryEntry => ({
  nonce,
  status: 'canonical',
  timestamp,
  newCommitment: `commitment-${nonce}`,
  inputNotes: [],
  outputNotes: [],
  decodeWarnings: []
});
const delta = (nonce: number): DeltaObject => ({
  accountId: 'account',
  nonce,
  prevCommitment: '',
  newCommitment: `commitment-${nonce}`,
  deltaPayload: { txSummary: { data: nonce.toString() }, signatures: [] },
  status: { status: 'canonical', timestamp },
  metadata: { proposal: { proposalType: 'swap' } }
});
let clients: Map<string, GuardianHttpClient>;
const shouldYield = jest.fn<Promise<string | null>, []>();
const createClient = jest.fn(async (_account: WalletAccount, endpoint: string) => {
  const guardian = clients.get(endpoint);
  if (!guardian) throw new Error(`Missing test source ${endpoint}`);
  return { guardian, guardianAccountId: 'account' };
});
const storedGeneration = async () => (await readGuardianHistoryState()).generation;
const run = async () =>
  recoverGuardianHistory(account, { createClient, shouldYield, generation: await storedGeneration() });

function source(endpoint: string, pages: HistoryPage[]) {
  const client = new GuardianHttpClient(endpoint);
  const history = jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [] });
  for (const page of pages) history.mockResolvedValueOnce(page);
  jest.spyOn(client, 'getDelta').mockImplementation(async (_accountId, nonce) => delta(nonce));
  clients.set(endpoint, client);
  return client;
}

beforeEach(async () => {
  jest.clearAllMocks();
  mockProvenBadgeNetwork.mockReturnValue('testnet');
  mockEffectiveNetwork = 'testnet';
  mockEndpointState = { override: null, feeFaucetId: undefined };
  forgetUnsupportedHistorySources();
  mockFeeScope = 'rpc-a|testnet';
  await transactions.clear();
  await clearGuardianHistoryCheckpoints();
  clients = new Map();
  source('https://one', [{ entries: [entry(2)], nextCursor: 'next' }, { entries: [entry(1)] }]);
  source('https://two', [{ entries: [entry(2), entry(3)] }]);
  shouldYield.mockResolvedValue(null);
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => ({
    summary: {
      accountId: 'account',
      inputNotes: [],
      outputNotes: [{ id: `note-${encoded}`, visibility: 'public', assets: [{ faucetId: 'asset', amount: '7' }] }]
    },
    p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [`note-${encoded}`] }
  }));
  jest.mocked(midenClientProxy.getGuardianResultCommitment).mockResolvedValue('commitment-2');
});

it('paginates current source first, removes duplicate operators, and merges duplicate deltas', async () => {
  expect(await run()).toEqual({ deferred: false, sourceFailures: 0, restored: 3, deferredSources: 0 });
  expect(createClient.mock.calls.map(call => call[1])).toEqual(['https://one', 'https://two']);
  const rows = await transactions.toArray();
  expect(rows).toHaveLength(3);
  expect(rows.every(row => row.recoveredBadgeNetwork === 'testnet')).toBe(true);
  expect(rows.find(row => row.recovery?.nonce === 2)?.recovery?.operators).toEqual(['https://one', 'https://two']);
  expect(clients.get('https://one')?.getDeltaHistory).toHaveBeenNthCalledWith(2, 'account', {
    limit: 50,
    cursor: 'next'
  });
  createClient.mockClear();
  await run();
  expect(createClient).not.toHaveBeenCalled();
  expect(await transactions.count()).toBe(3);
});

it('stores an empty badge provenance stamp when the recovery endpoints are not proven', async () => {
  mockProvenBadgeNetwork.mockReturnValue(undefined);
  await run();
  expect((await transactions.toArray()).every(row => row.recoveredBadgeNetwork === '')).toBe(true);
});

it('imports sent P2IDE notes before completing a history page', async () => {
  await run();
  expect(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).toHaveBeenCalledWith(
    { fullNotes: [], partialPublicNoteIds: ['note-2'] },
    account.publicKey,
    expect.objectContaining({ generation: await storedGeneration() }),
    expect.any(Function)
  );
});

it('keeps a failed note import pending and retries the history page', async () => {
  jest
    .mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates)
    .mockRejectedValueOnce(new Error('note import failed'));
  const result = await run();
  expect(result.sourceFailures).toBeGreaterThan(0);
  expect(await operatorCheckpoint('https://one')).toMatchObject({ failure: 'network' });
  expect((await operatorCheckpoint('https://one'))?.cursor).toBeUndefined();
  source('https://one', [{ entries: [entry(2)], nextCursor: 'next' }, { entries: [entry(1)] }]);
  expect((await run()).sourceFailures).toBe(0);
  expect((await operatorCheckpoint('https://one'))?.completed).toBe(true);
});

it('preserves a richer local action matched through its execution commitment', async () => {
  await transactions.add({
    id: 'local-bridge',
    type: 'bridged-send',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    initiatedAt: 1,
    displayIcon: 'SEND',
    resultBytes: new Uint8Array([1]),
    extraInputs: { destinationAddress: 'evm-address' }
  });
  await run();
  expect(await transactions.count()).toBe(3);
  const local = await transactions.get('local-bridge');
  expect(local?.extraInputs.destinationAddress).toBe('evm-address');
  expect(local?.recovery).toBeUndefined();
});

// A peer's threshold update, rotation or Guardian switch has no notes, and its backup receipt has no result bytes:
// only the final account commitment, which the receipt carries, ties it to the Guardian record.
it('keeps a restored backup receipt of a transaction with no notes, and adds no second row for it', async () => {
  await transactions.add({
    id: 'peer-threshold',
    type: 'update-procedure-threshold',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    initiatedAt: 1,
    displayIcon: 'DEFAULT',
    displayMessage: 'Account secured',
    transactionId: '0xpeer',
    restoredFromBackup: true,
    finalAccountCommitment: 'commitment-2'
  });
  for (const endpoint of ['https://one', 'https://two']) {
    const client = clients.get(endpoint);
    if (!client) throw new Error('Missing test source');
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => ({
      ...delta(nonce),
      metadata: { proposal: { proposalType: 'update_procedure_threshold' } }
    }));
  }
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async () => ({
    summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
    p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
  }));

  await run();
  const rows = await transactions.toArray();
  expect(rows.map(row => row.recovery?.nonce ?? row.id).sort()).toEqual([1, 3, 'peer-threshold']);
  expect(await transactions.get('peer-threshold')).toMatchObject({
    transactionId: '0xpeer',
    displayMessage: 'Account secured',
    restoredFromBackup: true
  });
  expect(midenClientProxy.getGuardianResultCommitment).not.toHaveBeenCalled();
});

it('gives a matched local consume only the retained recovery data, across a version upgrade', async () => {
  const localFields = {
    transactionId: '0xlocal',
    displayMessage: 'Claimed',
    displayIcon: 'RECEIVE' as const,
    extraInputs: { kept: 'local' }
  };
  await transactions.add({
    id: 'local-consume',
    type: 'consume',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    initiatedAt: 1,
    resultBytes: new Uint8Array([1]),
    ...localFields
  });
  // Both operators retain consume_notes deltas: nonces 2 and 1 on one, 2 and 3 on two.
  const serveConsumes = () => {
    const sources: Array<[string, HistoryPage[]]> = [
      ['https://one', [{ entries: [entry(2)], nextCursor: 'next' }, { entries: [entry(1)] }]],
      ['https://two', [{ entries: [entry(2), entry(3)] }]]
    ];
    for (const [endpoint, pages] of sources) {
      jest.spyOn(source(endpoint, pages), 'getDelta').mockImplementation(async (_account, nonce) => ({
        ...delta(nonce),
        metadata: { proposal: { proposalType: 'consume_notes' } }
      }));
    }
  };
  serveConsumes();
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => ({
    summary: {
      accountId: 'account',
      inputNotes: [
        { id: `in-${encoded}`, visibility: 'public', sender: 'sender', assets: [{ faucetId: 'asset', amount: '7' }] }
      ],
      outputNotes: []
    },
    p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
  }));
  await run();
  const first = await transactions.get('local-consume');
  expect(first).toMatchObject(localFields);
  expect(first?.recovery?.completeness).toBe('decoded');

  if (!first?.recovery) throw new Error('Missing recovery data');
  await transactions.update('local-consume', { recovery: { ...first.recovery, version: 1 } });
  await clearGuardianHistoryCheckpoints();
  serveConsumes();
  const second = await run();
  const upgraded = await transactions.get('local-consume');
  expect(upgraded).toMatchObject(localFields);
  expect(upgraded?.recovered).toBeUndefined();
  expect(upgraded?.restoredFromBackup).toBeUndefined();
  expect(upgraded?.recovery?.version).toBe(GUARDIAN_HISTORY_VERSION);
  expect(upgraded?.recovery?.operators).toEqual(['https://one', 'https://two']);
  // Only the two rows rebuilt from history count as restored.
  expect(second.restored).toBe(2);
});

it('keeps the cursor for an interrupted page and resumes without duplicate rows', async () => {
  const client = clients.get('https://one');
  if (!client) throw new Error('Missing test source');
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockResolvedValueOnce({ entries: [entry(2)], nextCursor: 'next' })
    .mockImplementationOnce(async () => {
      shouldYield.mockResolvedValue('wallet locked');
      return { entries: [entry(1)] };
    });
  expect((await run()).deferred).toBe(true);
  expect(await transactions.count()).toBe(1);
  expect(Object.values((await readGuardianHistoryState()).checkpoints)[0]?.cursor).toBe('next');
  shouldYield.mockResolvedValue(null);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(1)] });
  await run();
  expect(await transactions.count()).toBe(3);
});

it('defers a pass whose storage is wiped while a page is in flight', async () => {
  // A wallet that never imported a file has no generation key until the first read stores one.
  await putToStorage('guardian_history_generation_v1', null);
  const client = clients.get('https://one');
  if (!client) throw new Error('Missing test source');
  let release: (() => void) | undefined;
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise<HistoryPage>(resolve => {
          release = () => resolve({ entries: [entry(2)], nextCursor: 'next' });
        })
    );
  const pending = run();
  for (let i = 0; i < 100 && !release; i++) await new Promise(resolve => setTimeout(resolve, 0));
  if (!release) throw new Error('The page request never started');
  await putToStorage('guardian_history_generation_v1', null);
  release();
  expect((await pending).deferred).toBe(true);
  const stored = await fetchFromStorage<{ checkpoints: Record<string, { cursor?: string }> }>(
    'guardian_history_recovery_v1'
  );
  expect(Object.values(stored?.checkpoints ?? {}).some(value => value.cursor === 'next')).toBe(false);
  expect(await transactions.count()).toBe(0);
});

it('continues after an authentication failure and retries that source on the next run', async () => {
  const client = clients.get('https://one');
  if (!client) throw new Error('Missing test source');
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockRejectedValue(new GuardianHttpError(401, 'Unauthorized', 'auth'));
  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(1);
  expect(await transactions.count()).toBe(2);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(1)] });
  expect((await run()).sourceFailures).toBe(0);
  expect(await transactions.count()).toBe(3);
});

it('retries a transient failure only once and stops repeated cursors', async () => {
  const client = clients.get('https://one');
  if (!client) throw new Error('Missing test source');
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockRejectedValueOnce(new GuardianHttpError(503, 'Unavailable', 'network'))
    .mockResolvedValueOnce({ entries: [entry(3)], nextCursor: 'loop' })
    .mockResolvedValue({ entries: [entry(2)], nextCursor: 'loop' });
  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(3);
  expect(client.getDelta).toHaveBeenCalledTimes(1);
  expect((await operatorCheckpoint('https://one'))?.failure).toBe('invalid-data');
});

const operatorCheckpoint = async (operator: string) =>
  Object.values((await readGuardianHistoryState()).checkpoints).find(value => value.operator === operator);
const twoCheckpoint = () => operatorCheckpoint('https://two');
const saveCheckpoint = async (operator: string, fields: Partial<GuardianHistoryCheckpoint>) => {
  const { generation } = await readGuardianHistoryState();
  await saveGuardianHistoryCheckpoint(generation, {
    id: historyCheckpointId('testnet', 'account', operator),
    network: 'testnet',
    accountId: 'account',
    operator,
    version: GUARDIAN_HISTORY_VERSION,
    seenCursors: [],
    completed: false,
    restored: 0,
    ...fields
  });
};

it('stops a cursor that returns after another one', async () => {
  const client = source('https://two', [
    { entries: [entry(6)], nextCursor: 'a' },
    { entries: [entry(5)], nextCursor: 'b' },
    { entries: [entry(4)], nextCursor: 'a' }
  ]);
  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(3);
  expect(client.getDelta).toHaveBeenCalledTimes(2);
  expect((await twoCheckpoint())?.failure).toBe('invalid-data');
});

it('fails a source whose empty page still carries a cursor', async () => {
  const client = source('https://two', [
    { entries: [], nextCursor: 'c1' },
    { entries: [], nextCursor: 'c2' },
    { entries: [], nextCursor: 'c3' },
    { entries: [], nextCursor: 'c4' },
    { entries: [], nextCursor: 'c5' },
    { entries: [] }
  ]);
  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(1);
  expect((await twoCheckpoint())?.failure).toBe('invalid-data');
});

it('fails a source whose later page does not fall below the nonces it already returned', async () => {
  const client = source('https://two', [
    { entries: [entry(3)], nextCursor: 'a' },
    { entries: [entry(3)], nextCursor: 'b' }
  ]);
  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
  expect(client.getDelta).toHaveBeenCalledTimes(1);
  expect((await twoCheckpoint())?.failure).toBe('invalid-data');
});

it('keeps the entry cap across a resumed pass', async () => {
  const id = historyCheckpointId('testnet', 'account', 'https://one');
  const { generation } = await readGuardianHistoryState();
  await saveGuardianHistoryCheckpoint(generation, {
    id,
    network: 'testnet',
    accountId: 'account',
    operator: 'https://one',
    version: GUARDIAN_HISTORY_VERSION,
    cursor: 'resume',
    seenCursors: [],
    completed: false,
    restored: 0,
    lowestNonce: 100,
    entryCount: MAX_HISTORY_ENTRIES_PER_SOURCE - 1
  });
  const client = source('https://one', []);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(50), entry(49)] });
  const oneCheckpoint = () => operatorCheckpoint('https://one');
  const first = await run();
  expect(first.sourceFailures).toBe(1);
  expect(first.failed).toBeUndefined();
  expect(client.getDeltaHistory).toHaveBeenCalledWith('account', { limit: 50, cursor: 'resume' });
  expect(client.getDelta).not.toHaveBeenCalled();
  expect(await oneCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });

  // A restart in the same session counts it as failed without asking it again.
  const restart = await run();
  expect(restart.sourceFailures).toBe(1);
  expect(restart.failed).toBeUndefined();
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(1);
  expect(await oneCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });

  // The same overflow in every session is terminal once it has repeated up to the cap.
  forgetUnsupportedHistorySources();
  const second = await run();
  expect(second.sourceFailures).toBe(1);
  expect(second.failed).toBeUndefined();
  expect(await oneCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 2 });

  forgetUnsupportedHistorySources();
  expect((await run()).failed).toBe(true);
  expect(client.getDelta).not.toHaveBeenCalled();
  expect(await oneCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 3, terminal: true });
});

it('keeps the nonce bound across a resumed pass', async () => {
  const id = historyCheckpointId('testnet', 'account', 'https://two');
  const { generation } = await readGuardianHistoryState();
  await saveGuardianHistoryCheckpoint(generation, {
    id,
    network: 'testnet',
    accountId: 'account',
    operator: 'https://two',
    version: GUARDIAN_HISTORY_VERSION,
    cursor: 'resume',
    seenCursors: [],
    completed: false,
    restored: 0,
    lowestNonce: 100,
    entryCount: 0
  });
  const client = source('https://two', [{ entries: [entry(150)] }]);
  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledWith('account', { limit: 50, cursor: 'resume' });
  expect(client.getDelta).not.toHaveBeenCalled();
  expect((await twoCheckpoint())?.failure).toBe('invalid-data');
});

it('fails a source whose next cursor is longer than the bound, before reading any delta', async () => {
  const client = source('https://two', [
    { entries: [entry(3)], nextCursor: 'x'.repeat(MAX_HISTORY_CURSOR_LENGTH + 1) }
  ]);
  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(1);
  expect(client.getDelta).not.toHaveBeenCalled();
  expect((await twoCheckpoint())?.failure).toBe('invalid-data');
});

it('follows a next cursor exactly at the bound', async () => {
  const cursor = 'x'.repeat(MAX_HISTORY_CURSOR_LENGTH);
  const client = source('https://two', [{ entries: [entry(3)], nextCursor: cursor }, { entries: [] }]);
  expect((await run()).sourceFailures).toBe(0);
  expect(client.getDeltaHistory).toHaveBeenNthCalledWith(2, 'account', { limit: 50, cursor });
  expect(await twoCheckpoint()).toMatchObject({ completed: true });
});

it('fails a resumed source whose saved cursor is longer than the bound, without contacting it', async () => {
  const { generation } = await readGuardianHistoryState();
  await saveGuardianHistoryCheckpoint(generation, {
    id: historyCheckpointId('testnet', 'account', 'https://two'),
    network: 'testnet',
    accountId: 'account',
    operator: 'https://two',
    version: GUARDIAN_HISTORY_VERSION,
    cursor: 'x'.repeat(MAX_HISTORY_CURSOR_LENGTH + 1),
    seenCursors: [],
    completed: false,
    restored: 0
  });
  expect((await run()).sourceFailures).toBe(1);
  expect(createClient.mock.calls.map(call => call[1])).not.toContain('https://two');
  expect((await twoCheckpoint())?.failure).toBe('invalid-data');
});

it('keeps only the most recent cursors in the checkpoint', async () => {
  const pages: HistoryPage[] = Array.from({ length: MAX_HISTORY_SEEN_CURSORS + 5 }, (_, index) => ({
    entries: [entry(1_000 - index)],
    nextCursor: `cursor-${index}`
  }));
  source('https://two', [...pages, { entries: [] }]);
  expect((await run()).sourceFailures).toBe(0);
  const checkpoint = await twoCheckpoint();
  expect(checkpoint).toMatchObject({ completed: true });
  expect(checkpoint?.seenCursors).toHaveLength(MAX_HISTORY_SEEN_CURSORS);
  expect(checkpoint?.seenCursors.at(-1)).toBe(`cursor-${MAX_HISTORY_SEEN_CURSORS + 4}`);
});

it('retries a page request that never answers once, then files it as a network failure', async () => {
  await localSwitch('https://two');
  // Dexie runs on the real microtask queue; advancing the clock also runs its zero-delay timers.
  jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
  try {
    const client = source('https://two', []);
    jest.spyOn(client, 'getDeltaHistory').mockImplementation(() => new Promise<HistoryPage>(() => {}));
    let result: Awaited<ReturnType<typeof run>> | undefined;
    const pending = run().then(value => {
      result = value;
    });
    for (let i = 0; i < 1_000 && !result; i++) await jest.advanceTimersByTimeAsync(100);
    await pending;
    expect(result?.sourceFailures).toBe(1);
    expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
    expect((await twoCheckpoint())?.failure).toBe('network');
  } finally {
    jest.useRealTimers();
  }
});

it('defers an operator the account never used whose page request never answers, after one retry', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
  try {
    const client = source('https://two', []);
    jest.spyOn(client, 'getDeltaHistory').mockImplementation(() => new Promise<HistoryPage>(() => {}));
    let result: Awaited<ReturnType<typeof run>> | undefined;
    const pending = run().then(value => {
      result = value;
    });
    for (let i = 0; i < 1_000 && !result; i++) await jest.advanceTimersByTimeAsync(100);
    await pending;
    expect(result?.deferredSources).toBe(1);
    expect(result?.sourceFailures).toBe(0);
    expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
    expect(await twoCheckpoint()).toMatchObject({ failure: 'network', completed: false, deferredFailurePasses: 1 });
  } finally {
    jest.useRealTimers();
  }
});

it('reads a retried page from the retry, not from the attempt that timed out and answered late', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
  try {
    const client = source('https://two', []);
    jest
      .spyOn(client, 'getDeltaHistory')
      .mockImplementationOnce(
        () =>
          new Promise<HistoryPage>((_resolve, reject) => {
            setTimeout(() => reject(new GuardianHttpError(404, 'Not Found', '')), 15_500);
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<HistoryPage>(resolve => {
            setTimeout(() => resolve({ entries: [entry(3)] }), 1_000);
          })
      );
    let result: Awaited<ReturnType<typeof run>> | undefined;
    const pending = run().then(value => {
      result = value;
    });
    for (let i = 0; i < 1_000 && !result; i++) await jest.advanceTimersByTimeAsync(100);
    await pending;
    expect(result?.restored).toBe(3);
    expect(await transactions.count()).toBe(3);
    const checkpoint = await twoCheckpoint();
    expect(checkpoint).toMatchObject({ completed: true });
    expect(checkpoint?.failure).toBeUndefined();
  } finally {
    jest.useRealTimers();
  }
});

it('clears checkpoints on import and retains recovered records in backups', async () => {
  await run();
  const before = await transactions.toArray();
  await importDb(await exportDb());
  expect((await readGuardianHistoryState()).checkpoints).toEqual({});
  expect(await transactions.toArray()).toEqual(
    before.map(({ recoveredBadgeNetwork: _recoveredBadgeNetwork, ...row }) => row)
  );
  await run();
  expect(await transactions.count()).toBe(3);
});

it.each([{ proven: 'mainnet' }, { proven: undefined }])(
  'replaces forged recovered badge facts when provenance is $proven',
  async ({ proven }) => {
    await run();
    const canonical = (await transactions.toArray()).find(row => row.recovery?.nonce === 2);
    if (!canonical) throw new Error('Missing canonical receipt');
    await transactions.put({ ...canonical, type: 'send', amount: 999n, secondaryAccountId: 'foreign' });
    await importDb(await exportDb());
    mockProvenBadgeNetwork.mockReturnValue(proven);
    source('https://one', [{ entries: [entry(2)] }]);
    source('https://two', []);

    await run();

    const restored = (await transactions.get(canonical.id))!;
    expect(restored).toMatchObject({ type: 'swap', amount: 7n, recoveredBadgeNetwork: proven ?? '' });
    expect(restored.secondaryAccountId).toBe(canonical.secondaryAccountId);
    expect(badgesFromHistory([restored], [account.publicKey], ['first-send'])).toEqual([]);
  }
);

it.each(['import', 'completed-checkpoint'])('restores canonical send facts after %s recovery', async mode => {
  const serve = () => {
    const client = source('https://one', [{ entries: [entry(2)] }]);
    jest.spyOn(client, 'getDelta').mockImplementation(async (_accountId, nonce) => ({
      ...delta(nonce),
      metadata: { proposal: { proposalType: 'p2id', recipientId: 'foreign' } }
    }));
    source('https://two', []);
  };
  serve();
  await run();
  const canonical = (await transactions.toArray())[0];
  if (!canonical?.recovery) throw new Error('Missing canonical send');
  await transactions.put({ ...canonical, type: 'execute', amount: 999n, secondaryAccountId: 'other' });
  if (mode === 'import') {
    await importDb(await exportDb());
  } else {
    await transactions.update(canonical.id, { recovery: { ...canonical.recovery, version: 5 } });
    await clearGuardianHistoryCheckpoints();
    await saveGuardianHistoryCheckpoint(await storedGeneration(), {
      id: JSON.stringify(['testnet', 'account', 'https://one', 5]),
      network: 'testnet',
      accountId: 'account',
      operator: 'https://one',
      version: 5,
      seenCursors: ['old'],
      completed: true,
      restored: 1,
      entryCount: 1
    });
  }
  mockProvenBadgeNetwork.mockReturnValue('mainnet');
  serve();

  await run();

  const restored = (await transactions.get(canonical.id))!;
  expect(restored).toMatchObject({
    type: 'send',
    amount: 7n,
    secondaryAccountId: 'foreign',
    recoveredBadgeNetwork: 'mainnet'
  });
  expect(badgesFromHistory([restored], [account.publicKey], ['first-send'])).toEqual(['first-send']);
  expect(await transactions.count()).toBe(1);
  const checkpoints = (await readGuardianHistoryState()).checkpoints;
  expect(checkpoints[historyCheckpointId('testnet', 'account', 'https://one')]).toMatchObject({
    version: GUARDIAN_HISTORY_VERSION,
    completed: true
  });
  createClient.mockClear();
  await run();
  expect(createClient).not.toHaveBeenCalled();
});

it('refreshes a same-version recovered swap amount while preserving its settlement stamp', async () => {
  await run();
  const canonical = (await transactions.toArray()).find(row => row.recovery?.nonce === 2);
  if (!canonical) throw new Error('Missing canonical swap');
  await transactions.put({ ...canonical, amount: 999n, extraInputs: { ...canonical.extraInputs, settledAt: 160 } });
  await clearGuardianHistoryCheckpoints();
  mockProvenBadgeNetwork.mockReturnValue('mainnet');
  source('https://one', [{ entries: [entry(2)] }]);
  source('https://two', []);

  await run();

  expect(await transactions.get(canonical.id)).toMatchObject({
    amount: 7n,
    recoveredBadgeNetwork: 'mainnet',
    extraInputs: { settledAt: 160 }
  });
});

it.each([
  [404, 'account_not_found', 'account-not-found'],
  [404, '', 'unsupported'],
  [401, '', 'authentication'],
  [403, '', 'authentication'],
  [503, '', 'network']
])('classifies HTTP %s with body %s', (status, body, failure) => {
  if (typeof status !== 'number' || typeof body !== 'string') throw new Error('Invalid test case');
  expect(classifyHistoryFailure(new GuardianHttpError(status, '', body))).toBe(failure);
});

it('treats an absent account on another Guardian as an empty completed source', async () => {
  const client = clients.get('https://two');
  if (!client) throw new Error('Missing test source');
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockRejectedValue(new GuardianHttpError(404, 'Not Found', 'account_not_found'));
  expect(await run()).toEqual({ deferred: false, sourceFailures: 0, restored: 2, deferredSources: 0 });
  const checkpoint = Object.values((await readGuardianHistoryState()).checkpoints).find(
    value => value.operator === 'https://two'
  );
  expect(checkpoint).toMatchObject({ completed: true });
  expect(checkpoint?.failure).toBeUndefined();
  createClient.mockClear();
  await run();
  expect(createClient).not.toHaveBeenCalled();
});

it('records the history step before its first yield check', async () => {
  shouldYield.mockResolvedValue('transaction in flight');
  expect((await run()).deferred).toBe(true);
  expect(reportGuardianNoteRecoveryProgress).toHaveBeenCalledWith({
    accountId: 'account',
    step: 'history',
    operator: 'https://one',
    restored: 0,
    sourcesClean: true,
    historyGeneration: await storedGeneration()
  });
  expect(createClient).not.toHaveBeenCalled();
});

const historyWrites = (operator: string) => {
  const report = jest.mocked(reportGuardianNoteRecoveryProgress).mock;
  return report.calls
    .map(([progress], index) => ({ progress, order: report.invocationCallOrder[index]! }))
    .filter(({ progress }) => progress.operator === operator);
};

function held() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => {
    release = resolve;
  });
  return { promise, release };
}

// Longer than six refresh intervals.
const WAIT_MS = 200_000;

// Dexie runs on the real microtask queue; advancing the clock also runs its zero-delay timers.
const fakeTimers = () => jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });

async function until(done: () => boolean) {
  for (let i = 0; i < 1_000 && !done(); i++) await jest.advanceTimersByTimeAsync(0);
  expect(done()).toBe(true);
}

function startRun(context: Partial<Parameters<typeof recoverGuardianHistory>[1]> = {}) {
  const state: { resolved: boolean; result?: Awaited<ReturnType<typeof recoverGuardianHistory>> } = {
    resolved: false
  };
  const events: string[] = [];
  const done = storedGeneration()
    .then(generation => recoverGuardianHistory(account, { createClient, shouldYield, generation, ...context }))
    .then(result => {
      events.push('run');
      state.resolved = true;
      state.result = result;
    });
  return { state, events, done };
}

it('keeps the page head published and checkpoint unadvanced while its batched P2IDE import is pending', async () => {
  fakeTimers();
  const batchImport = held();
  const completedNotes: string[] = [];
  const checkpoints: Array<{ completed: boolean; notes: string[] }> = [];
  const actualSave =
    jest.requireActual<typeof import('../guardian/history-storage')>(
      '../guardian/history-storage'
    ).saveGuardianHistoryCheckpoint;
  source('https://one', [{ entries: [entry(3), entry(2)] }]);
  source('https://two', []);
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => ({
    summary: {
      accountId: account.publicKey,
      inputNotes: [],
      outputNotes: [0, 1].map(index => ({
        id: `note-${encoded}-${index}`,
        visibility: 'public',
        assets: [{ faucetId: 'asset', amount: '7' }]
      }))
    },
    p2ideCandidates: {
      fullNotes: [],
      partialPublicNoteIds: [0, 1].map(index => `note-${encoded}-${index}`)
    }
  }));
  jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mockImplementation(async candidates => {
    await batchImport.promise;
    completedNotes.push(...candidates.partialPublicNoteIds);
  });
  jest.mocked(saveGuardianHistoryCheckpoint).mockImplementation(async (generation, checkpoint, shouldPersist) => {
    checkpoints.push({ completed: checkpoint.completed, notes: [...completedNotes] });
    return actualSave(generation, checkpoint, shouldPersist);
  });
  const pass = startRun();
  try {
    await until(() => jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mock.calls.length === 1);
    const headRow = (await transactions.toArray()).find(row => row.recovery?.nonce === 3);
    expect(headRow).toBeDefined();
    expect(headRow).toMatchObject({
      status: ITransactionStatus.Completed,
      recovered: true,
      restoredFromBackup: true,
      recovery: { nonce: 3, finalCommitment: 'commitment-3' }
    });
    expect((await operatorCheckpoint('https://one'))?.cursor).toBeUndefined();
    expect((await operatorCheckpoint('https://one'))?.completed).not.toBe(true);
    expect(pass.state.resolved).toBe(false);
    expect(completedNotes).toEqual([]);

    batchImport.release();
    await until(() => pass.state.resolved);
    expect(completedNotes).toEqual(['note-3-0', 'note-3-1', 'note-2-0', 'note-2-1']);
    expect(
      checkpoints.filter(checkpoint => checkpoint.completed).every(checkpoint => checkpoint.notes.length === 4)
    ).toBe(true);
    expect((await operatorCheckpoint('https://one'))?.completed).toBe(true);
    expect(await transactions.count()).toBe(2);
  } finally {
    batchImport.release();
    try {
      await until(() => pass.state.resolved);
      await pass.done;
    } finally {
      jest.mocked(saveGuardianHistoryCheckpoint).mockImplementation(actualSave);
      jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mockImplementation(async () => undefined);
      jest.useRealTimers();
    }
  }
});

it('batches P2IDE note imports once per page after decoding entries newest-first', async () => {
  fakeTimers();
  const batchImport = held();
  const requestedNonces: number[] = [];
  const completedNotes: string[] = [];
  const consumed: string[] = [];
  const client = source('https://one', [{ entries: [entry(3), entry(2), entry(1)] }]);
  source('https://two', []);
  jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
    requestedNonces.push(nonce);
    await Promise.resolve();
    return delta(nonce);
  });
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => {
    consumed.push(encoded);
    return {
      summary: {
        accountId: account.publicKey,
        inputNotes: [],
        outputNotes: [{ id: `note-${encoded}`, visibility: 'public', assets: [] }]
      },
      p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [`note-${encoded}`] }
    };
  });
  jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mockImplementation(async candidates => {
    await batchImport.promise;
    completedNotes.push(...candidates.partialPublicNoteIds);
  });
  const pass = startRun();
  try {
    await until(() => jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mock.calls.length === 1);
    expect(requestedNonces).toEqual([3, 2, 1]);
    expect(consumed).toEqual(['3', '2', '1']);
    expect(completedNotes).toEqual([]);
    expect((await operatorCheckpoint('https://one'))?.completed).not.toBe(true);

    batchImport.release();
    await until(() => pass.state.resolved);
    expect(completedNotes).toEqual(['note-3', 'note-2', 'note-1']);
    expect(await transactions.count()).toBe(3);
    expect((await operatorCheckpoint('https://one'))?.completed).toBe(true);
  } finally {
    batchImport.release();
    try {
      await until(() => pass.state.resolved);
      await pass.done;
    } finally {
      jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mockImplementation(async () => undefined);
      jest.useRealTimers();
    }
  }
});

function twoOutputsPerEntry() {
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => ({
    summary: {
      accountId: account.publicKey,
      inputNotes: [],
      outputNotes: [0, 1].map(index => ({
        id: `note-${encoded}-${index}`,
        visibility: 'public',
        assets: [{ faucetId: 'asset', amount: '7' }]
      }))
    },
    p2ideCandidates: {
      fullNotes: [],
      partialPublicNoteIds: [0, 1].map(index => `note-${encoded}-${index}`)
    }
  }));
}

it('replays a page whose row was saved before an interrupted note import without losing or duplicating anything', async () => {
  const imported: string[] = [];
  let crash = true;
  source('https://one', [{ entries: [entry(3), entry(2)] }]);
  source('https://two', []);
  twoOutputsPerEntry();
  jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mockImplementation(async candidates => {
    if (crash) {
      shouldYield.mockResolvedValue('wallet locked');
      return;
    }
    imported.push(...candidates.partialPublicNoteIds);
  });
  try {
    const first = await run();
    expect(first.deferred).toBe(true);
    expect((await transactions.toArray()).map(row => row.recovery?.nonce).sort()).toEqual([2, 3]);
    expect(imported).toEqual([]);
    expect((await operatorCheckpoint('https://one'))?.completed).not.toBe(true);
    expect((await operatorCheckpoint('https://one'))?.cursor).toBeUndefined();

    crash = false;
    shouldYield.mockResolvedValue(null);
    // The source answers the same first page again, as it does for a pass that never saved a cursor.
    jest.mocked(clients.get('https://one')!.getDeltaHistory).mockResolvedValueOnce({ entries: [entry(3), entry(2)] });
    const second = await run();
    expect(second).toEqual({ deferred: false, sourceFailures: 0, restored: 2, deferredSources: 0 });
    expect(imported).toEqual(['note-3-0', 'note-3-1', 'note-2-0', 'note-2-1']);
    const rows = await transactions.toArray();
    expect(rows.map(row => row.recovery?.nonce).sort()).toEqual([2, 3]);
    expect(new Set(rows.map(row => row.id)).size).toBe(2);
    expect((await operatorCheckpoint('https://one'))?.completed).toBe(true);
  } finally {
    jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mockImplementation(async () => undefined);
  }
});

it('reads the in-flight transaction queue once per entry, not once per check', async () => {
  const cheap = jest.fn<Promise<string | null>, []>(async () => null);
  source('https://one', [{ entries: [entry(3), entry(2), entry(1)] }]);
  source('https://two', []);
  twoOutputsPerEntry();
  const result = await recoverGuardianHistory(account, {
    createClient,
    shouldYield,
    shouldYieldCheap: cheap,
    generation: await storedGeneration()
  });
  expect(result.deferred).toBe(false);
  expect(await transactions.count()).toBe(3);
  expect(shouldYield.mock.calls.length).toBeLessThanOrEqual(10);
  expect(cheap.mock.calls.length).toBeGreaterThanOrEqual(15);
});

it('still yields in the middle of an entry through the per-check guard', async () => {
  const cheap = jest.fn<Promise<string | null>, []>(async () => null);
  source('https://one', [{ entries: [entry(3), entry(2)] }]);
  source('https://two', []);
  twoOutputsPerEntry();
  jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mockImplementation(async () => {
    cheap.mockResolvedValue('wallet locked');
  });
  try {
    const result = await recoverGuardianHistory(account, {
      createClient,
      shouldYield,
      shouldYieldCheap: cheap,
      generation: await storedGeneration()
    });
    expect(result.deferred).toBe(true);
    expect(jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates)).toHaveBeenCalledTimes(1);
  } finally {
    jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mockImplementation(async () => undefined);
  }
});

/** A createClient that waits on `built` for operator two. */
function slowOperatorTwo(built: { promise: Promise<void> }) {
  return jest.fn(async (walletAccount: WalletAccount, endpoint: string) => {
    if (endpoint === 'https://two') await built.promise;
    return createClient(walletAccount, endpoint);
  });
}

const liveWritesAfter = (operator: string, order: number) =>
  historyWrites(operator).filter(({ progress, order: written }) => progress.step === 'history' && written > order);

it('rewrites the live history record on the refresh interval while a delta request waits', async () => {
  fakeTimers();
  const answer = held();
  try {
    const client = source('https://one', []);
    // The page answers a second in, so the delta request's wait does not start on an interval boundary.
    jest
      .spyOn(client, 'getDeltaHistory')
      .mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ entries: [entry(4)] }), 1_000)));
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
      await answer.promise;
      return delta(nonce);
    });
    const pass = startRun();
    await until(() => jest.mocked(client.getDeltaHistory).mock.calls.length > 0);
    await jest.advanceTimersByTimeAsync(1_000);
    await until(() => jest.mocked(client.getDelta).mock.calls.length > 0);
    const asked = jest.mocked(client.getDelta).mock.invocationCallOrder[0]!;
    await jest.advanceTimersByTimeAsync(WAIT_MS);
    // A delta request has a 15 s deadline and one retry, so its wait spans one interval, not six.
    const during = liveWritesAfter('https://one', asked);
    expect(during.length).toBeGreaterThanOrEqual(1);
    for (const { progress } of during) {
      expect(progress).toMatchObject({ sourcesClean: true, historyGeneration: await storedGeneration() });
    }
    answer.release();
    await until(() => pass.state.resolved);
    expect(pass.state.result?.sourceFailures).toBe(1);
  } finally {
    answer.release();
    jest.useRealTimers();
  }
});

it('writes the live history record per page, not per entry, while the refresh interval has not passed', async () => {
  source('https://one', [{ entries: [entry(4), entry(3), entry(2)] }]);
  await run();
  expect(historyWrites('https://one')).toHaveLength(2);
});

it('rewrites the live history record on the refresh interval while a decode waits', async () => {
  fakeTimers();
  const decoded = held();
  try {
    source('https://one', [{ entries: [entry(4)] }]);
    const decode = jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates);
    const decodeSummary = decode.getMockImplementation()!;
    decode.mockImplementation(async (encoded, accountId, bound) => {
      await decoded.promise;
      return decodeSummary(encoded, accountId, bound);
    });
    const pass = startRun();
    await until(() => decode.mock.calls.length > 0);
    const waiting = decode.mock.invocationCallOrder[0]!;
    await jest.advanceTimersByTimeAsync(WAIT_MS);
    expect(liveWritesAfter('https://one', waiting).length).toBeGreaterThanOrEqual(6);
    decoded.release();
    await until(() => pass.state.resolved);
  } finally {
    decoded.release();
    jest.useRealTimers();
  }
});

it("rewrites the live history record on the refresh interval while the next operator's createClient waits", async () => {
  fakeTimers();
  const built = held();
  try {
    const slowCreateClient = slowOperatorTwo(built);
    const pass = startRun({ createClient: slowCreateClient });
    await until(() => slowCreateClient.mock.calls.length > 1);
    const waiting = slowCreateClient.mock.invocationCallOrder[1]!;
    await jest.advanceTimersByTimeAsync(WAIT_MS);
    expect(liveWritesAfter('https://two', waiting).length).toBeGreaterThanOrEqual(6);
    built.release();
    await until(() => pass.state.resolved);
  } finally {
    built.release();
    jest.useRealTimers();
  }
});

it('writes nothing on the refresh interval once the pass has returned', async () => {
  fakeTimers();
  try {
    const pass = startRun();
    await until(() => pass.state.resolved);
    const calls = jest.mocked(reportGuardianNoteRecoveryProgress).mock.calls.length;
    await jest.advanceTimersByTimeAsync(WAIT_MS);
    expect(reportGuardianNoteRecoveryProgress).toHaveBeenCalledTimes(calls);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

it('returns only after a refresh write in flight has settled', async () => {
  fakeTimers();
  const built = held();
  const write = held();
  let heldWrite = false;
  try {
    const slowCreateClient = slowOperatorTwo(built);
    const pass = startRun({ createClient: slowCreateClient });
    jest.mocked(reportGuardianNoteRecoveryProgress).mockImplementation(async progress => {
      if (heldWrite || progress.operator !== 'https://two' || slowCreateClient.mock.calls.length < 2) return;
      heldWrite = true;
      await write.promise;
      pass.events.push('refresh write');
    });
    await until(() => slowCreateClient.mock.calls.length > 1);
    await jest.advanceTimersByTimeAsync(GUARDIAN_HISTORY_PROGRESS_REFRESH_MS);
    expect(heldWrite).toBe(true);

    built.release();
    // The interval is the pass's only timer once its requests have settled, so none left means it has been cleared.
    await until(() => jest.getTimerCount() === 0);
    for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
    expect(pass.state.resolved).toBe(false);

    write.release();
    await until(() => pass.state.resolved);
    expect(pass.events).toEqual(['refresh write', 'run']);
  } finally {
    built.release();
    write.release();
    jest.mocked(reportGuardianNoteRecoveryProgress).mockReset();
    jest.useRealTimers();
  }
});

it.each([
  [
    'the wallet locks',
    async () => {
      shouldYield.mockResolvedValue('wallet locked');
    }
  ],
  [
    'the generation marker is removed',
    async () => {
      await putToStorage('guardian_history_generation_v1', null);
    }
  ]
])('writes nothing on the refresh interval once %s', async (_case, interrupt) => {
  fakeTimers();
  const built = held();
  try {
    const slowCreateClient = slowOperatorTwo(built);
    const pass = startRun({ createClient: slowCreateClient });
    await until(() => slowCreateClient.mock.calls.length > 1);
    await interrupt();
    const interrupted = jest.mocked(reportGuardianNoteRecoveryProgress).mock.invocationCallOrder.at(-1)!;
    await jest.advanceTimersByTimeAsync(WAIT_MS);
    expect(liveWritesAfter('https://two', interrupted)).toEqual([]);
    built.release();
    await until(() => pass.state.resolved);
    expect(pass.state.result?.deferred).toBe(true);
  } finally {
    built.release();
    jest.useRealTimers();
  }
});

it('defers a run whose generation was read before the key was removed', async () => {
  const generation = await storedGeneration();
  await putToStorage('guardian_history_generation_v1', null);
  expect((await recoverGuardianHistory(account, { createClient, shouldYield, generation })).deferred).toBe(true);
  expect(reportGuardianNoteRecoveryProgress).not.toHaveBeenCalled();
  expect(createClient).not.toHaveBeenCalled();
  expect((await readGuardianHistoryState()).checkpoints).toEqual({});
  expect(await transactions.count()).toBe(0);
});

const runWithClientBuildError = async (error: Error) =>
  recoverGuardianHistory(account, {
    createClient: async () => {
      throw error;
    },
    shouldYield,
    generation: await storedGeneration()
  });

it('reports an eviction that ends the pass', async () => {
  expect(await runWithClientBuildError(new WasmClientPoisonedError('watchdog'))).toEqual({
    deferred: true,
    evicted: true,
    sourceFailures: 0,
    restored: 0,
    deferredSources: 0
  });
});

it('reports a name-only eviction the same way', async () => {
  const error = new Error('evicted');
  error.name = 'WasmClientPoisonedError';
  expect(await runWithClientBuildError(error)).toEqual({
    deferred: true,
    evicted: true,
    sourceFailures: 0,
    restored: 0,
    deferredSources: 0
  });
});

it('does not mark a yield as an eviction', async () => {
  const result = await runWithClientBuildError(new OperationAbortedError('op-1', 'deadline'));
  expect(result.deferred).toBe(true);
  expect(result.evicted).toBeUndefined();
});

it('defers a terminated client like a yield, not an eviction', async () => {
  const result = await runWithClientBuildError(new Error('Client terminated'));
  expect(result.deferred).toBe(true);
  expect(result.evicted).toBeUndefined();
});

it('defers an operator the account never used while it serves no history, once per session and up to a cap', async () => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockRejectedValue(new GuardianHttpError(404, 'Not Found', ''));
  expect(await run()).toEqual({ deferred: false, sourceFailures: 0, restored: 2, deferredSources: 1 });
  expect(await twoCheckpoint()).toMatchObject({ completed: false, failure: 'unsupported', unsupportedPasses: 1 });
  expect(jest.mocked(reportGuardianNoteRecoveryProgress).mock.calls.every(([progress]) => progress.sourcesClean)).toBe(
    true
  );

  // A deferral restart in the same session skips it without spending a pass.
  createClient.mockClear();
  expect((await run()).deferredSources).toBe(1);
  expect(createClient.mock.calls.map(call => call[1])).not.toContain('https://two');
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(1);

  forgetUnsupportedHistorySources();
  expect((await run()).deferredSources).toBe(1);
  expect(await twoCheckpoint()).toMatchObject({ completed: false, failure: 'unsupported', unsupportedPasses: 2 });

  forgetUnsupportedHistorySources();
  expect((await run()).deferredSources).toBe(0);
  expect(await twoCheckpoint()).toMatchObject({ completed: true, failure: 'unsupported', unsupportedPasses: 3 });

  forgetUnsupportedHistorySources();
  createClient.mockClear();
  await run();
  expect(createClient.mock.calls.map(call => call[1])).not.toContain('https://two');
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(3);
});

it('does not record an unsupported answer that settles after a lock in the session the lock started', async () => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockImplementationOnce(async () => {
    forgetUnsupportedHistorySources();
    throw new GuardianHttpError(404, 'Not Found', '');
  });
  expect((await run()).deferredSources).toBe(1);
  expect(await twoCheckpoint()).toMatchObject({ completed: false, failure: 'unsupported', unsupportedPasses: 1 });

  createClient.mockClear();
  expect((await run()).deferredSources).toBe(0);
  expect(createClient.mock.calls.map(call => call[1])).toContain('https://two');
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
  expect(await twoCheckpoint()).toMatchObject({ completed: true });
});

it('records an unsupported answer to a request issued after a lock in the session the lock started', async () => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockRejectedValue(new GuardianHttpError(404, 'Not Found', ''));
  // A lock and unlock land while operator one is read, before operator two is asked.
  const lockingCreateClient = jest.fn(async (walletAccount: WalletAccount, endpoint: string) => {
    if (endpoint === 'https://one') forgetUnsupportedHistorySources();
    return createClient(walletAccount, endpoint);
  });
  const generation = await storedGeneration();
  expect(
    (await recoverGuardianHistory(account, { createClient: lockingCreateClient, shouldYield, generation }))
      .deferredSources
  ).toBe(1);

  expect((await run()).deferredSources).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(1);
  expect(await twoCheckpoint()).toMatchObject({ completed: false, failure: 'unsupported', unsupportedPasses: 1 });
});

it('records an unsupported answer to a retry issued after a lock in the session the lock started', async () => {
  const client = source('https://two', []);
  let attempts = 0;
  jest.spyOn(client, 'getDeltaHistory').mockImplementation(async () => {
    // A lock and unlock land while the first attempt is in flight, so its retry is issued in the new session.
    if (attempts++ === 0) {
      forgetUnsupportedHistorySources();
      throw new GuardianHttpError(503, 'Unavailable', 'network');
    }
    throw new GuardianHttpError(404, 'Not Found', '');
  });
  expect((await run()).deferredSources).toBe(1);

  expect((await run()).deferredSources).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
  expect(await twoCheckpoint()).toMatchObject({ completed: false, failure: 'unsupported', unsupportedPasses: 1 });
});

it('does not record invalid data that settles after a lock in the session the lock started', async () => {
  const client = source('https://two', []);
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockResolvedValue({ entries: [], nextCursor: 'x' })
    .mockImplementationOnce(async () => {
      forgetUnsupportedHistorySources();
      return { entries: [], nextCursor: 'x' };
    });
  expect((await run()).sourceFailures).toBe(1);
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });

  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 2 });
});

it('records invalid data from a retry issued after a lock in the session the lock started', async () => {
  const client = source('https://two', []);
  let attempts = 0;
  jest.spyOn(client, 'getDeltaHistory').mockImplementation(async () => {
    if (attempts++ === 0) {
      forgetUnsupportedHistorySources();
      throw new GuardianHttpError(503, 'Unavailable', 'network');
    }
    return { entries: [], nextCursor: 'x' };
  });
  expect((await run()).sourceFailures).toBe(1);
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });

  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });
});

/** Makes the summary of one entry fail its decode with `error`, while the others decode as before. */
const failDecodeOf = (
  encoded: string,
  error: Error = new GuardianHistoryDataError('Guardian summary does not deserialize')
) => {
  const decode = jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).getMockImplementation();
  if (!decode) throw new Error('Missing decode implementation');
  jest
    .mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates)
    .mockImplementation(async (value, accountId, bound) => {
      if (value === encoded) throw error;
      return decode(value, accountId, bound);
    });
};

/** As failDecodeOf, but every decode of that entry rejects with a fresh `make()`, after running `first` on the first. */
const abortDecodeOf = (encoded: string, make: () => Error, first: () => void) => {
  const decode = jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).getMockImplementation();
  if (!decode) throw new Error('Missing decode implementation');
  let calls = 0;
  jest
    .mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates)
    .mockImplementation(async (value, accountId, bound) => {
      if (value !== encoded) return decode(value, accountId, bound);
      if (calls++ === 0) first();
      throw make();
    });
};

const aborts: Array<[string, () => Error]> = [
  ['an eviction', () => new WasmClientPoisonedError('realm-error')],
  ['an offscreen abort', () => new OperationAbortedError('op-1', 'deadline')],
  ['a terminated client', () => new Error('Client terminated')]
];
const decodesOf = (value: string) =>
  jest
    .mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates)
    .mock.calls.filter(([encoded]) => encoded === value).length;

it('counts a summary that fails its decode as invalid data once per session, up to the cap', async () => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
  failDecodeOf('3');
  const first = await run();
  expect(first.sourceFailures).toBe(1);
  expect(first.failed).toBeUndefined();
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });

  forgetUnsupportedHistorySources();
  const second = await run();
  expect(second.sourceFailures).toBe(1);
  expect(second.failed).toBeUndefined();
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 2 });

  forgetUnsupportedHistorySources();
  expect(await run()).toEqual({ deferred: false, sourceFailures: 1, restored: 2, failed: true, deferredSources: 0 });
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 3, terminal: true });
});

it.each(aborts)(
  'charges %s of a summary decode to its source as a network failure, asked once per session',
  async (_kind, make) => {
    await localSwitch('https://two');
    const client = source('https://two', []);
    jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
    failDecodeOf('3', make());
    expect(await run()).toEqual({ deferred: false, sourceFailures: 1, restored: 2, deferredSources: 0 });
    expect(await twoCheckpoint()).toMatchObject({ failure: 'network', completed: false });
    expect((await twoCheckpoint())?.invalidDataPasses).toBeUndefined();

    expect(await run()).toEqual({ deferred: false, sourceFailures: 1, restored: 2, deferredSources: 0 });
    expect(decodesOf('3')).toBe(1);
    expect(client.getDeltaHistory).toHaveBeenCalledTimes(1);
    expect(client.getDelta).toHaveBeenCalledTimes(1);

    forgetUnsupportedHistorySources();
    const third = await run();
    expect(decodesOf('3')).toBe(2);
    expect(third.sourceFailures).toBe(1);
    expect(third.failed).toBeUndefined();
    expect((await twoCheckpoint())?.invalidDataPasses).toBeUndefined();
  }
);

it.each(aborts)(
  'counts %s of a summary decode from an operator the account never used once per session',
  async (_kind, make) => {
    const client = source('https://two', []);
    jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
    failDecodeOf('3', make());
    for (let restart = 0; restart < 2; restart++) {
      expect(await run()).toEqual({ deferred: false, sourceFailures: 0, restored: 2, deferredSources: 1 });
      expect((await twoCheckpoint())?.abortedDecodePasses).toBe(1);
      expect((await twoCheckpoint())?.deferredFailurePasses).toBeUndefined();
    }
    expect(decodesOf('3')).toBe(1);
    expect(client.getDeltaHistory).toHaveBeenCalledTimes(1);
    expect(client.getDelta).toHaveBeenCalledTimes(1);
    expect(await twoCheckpoint()).toMatchObject({ failure: 'network', completed: false });
    expect((await twoCheckpoint())?.invalidDataPasses).toBeUndefined();

    forgetUnsupportedHistorySources();
    await run();
    expect(decodesOf('3')).toBe(2);
    expect((await twoCheckpoint())?.abortedDecodePasses).toBe(2);
    expect((await twoCheckpoint())?.deferredFailurePasses).toBeUndefined();
  }
);

it.each(aborts)('defers %s of a summary decode that lands after the pass was interrupted', async (_kind, make) => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
  abortDecodeOf('3', make, () => shouldYield.mockResolvedValue('wallet locked'));
  const first = await run();
  expect(first.deferred).toBe(true);
  expect(first.sourceFailures).toBe(0);
  expect((await twoCheckpoint())?.failure).toBeUndefined();

  shouldYield.mockResolvedValue(null);
  await run();
  expect(decodesOf('3')).toBe(2);
});

const addLocalResult = () =>
  transactions.add({
    id: 'local-result',
    type: 'send',
    displayIcon: 'SEND',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    initiatedAt: 1,
    resultBytes: new Uint8Array([1])
  });
const commitmentCalls = () => jest.mocked(midenClientProxy.getGuardianResultCommitment).mock.calls.length;
// Every pass of every source reads the same page with records, so each pass reaches the commitment decode.
const serveEveryPass = (endpoint: string, page: HistoryPage) => {
  const client = clients.get(endpoint);
  if (!client) throw new Error(`Missing test source ${endpoint}`);
  jest.spyOn(client, 'getDeltaHistory').mockReset().mockResolvedValue(page);
};

it.each(aborts)(
  'charges %s of a local result-commitment decode to its source, asked once per session',
  async (_kind, make) => {
    await localSwitch('https://two');
    await addLocalResult();
    serveEveryPass('https://one', { entries: [entry(2)] });
    serveEveryPass('https://two', { entries: [entry(2), entry(3)] });
    jest.mocked(midenClientProxy.getGuardianResultCommitment).mockImplementation(async () => {
      throw make();
    });
    const first = await run();
    expect(first.deferred).toBe(false);
    expect(first.sourceFailures).toBe(2);
    expect(commitmentCalls()).toBe(2);
    expect(await twoCheckpoint()).toMatchObject({ failure: 'network', completed: false });

    await run();
    expect(commitmentCalls()).toBe(2);

    forgetUnsupportedHistorySources();
    await run();
    expect(commitmentCalls()).toBe(4);
  }
);

it.each(aborts)(
  'defers %s of a local result-commitment decode for an operator the account never used, asked once per session',
  async (_kind, make) => {
    await addLocalResult();
    serveEveryPass('https://one', { entries: [entry(2)] });
    serveEveryPass('https://two', { entries: [entry(2), entry(3)] });
    jest.mocked(midenClientProxy.getGuardianResultCommitment).mockImplementation(async () => {
      throw make();
    });
    const first = await run();
    expect(first).toMatchObject({ deferred: false, sourceFailures: 1, deferredSources: 1 });
    expect(commitmentCalls()).toBe(2);
    expect(await twoCheckpoint()).toMatchObject({ failure: 'network', completed: false, abortedDecodePasses: 1 });
    expect((await twoCheckpoint())?.deferredFailurePasses).toBeUndefined();

    await run();
    expect(commitmentCalls()).toBe(2);
    expect((await twoCheckpoint())?.abortedDecodePasses).toBe(1);
    expect((await twoCheckpoint())?.deferredFailurePasses).toBeUndefined();

    forgetUnsupportedHistorySources();
    await run();
    expect(commitmentCalls()).toBe(4);
    expect((await twoCheckpoint())?.abortedDecodePasses).toBe(2);
    expect((await twoCheckpoint())?.deferredFailurePasses).toBeUndefined();
  }
);

it.each(aborts)(
  'defers %s of a local result-commitment decode that lands after the pass was interrupted',
  async (_kind, make) => {
    await addLocalResult();
    let calls = 0;
    jest.mocked(midenClientProxy.getGuardianResultCommitment).mockImplementation(async () => {
      if (calls++ === 0) shouldYield.mockResolvedValue('wallet locked');
      throw make();
    });
    const first = await run();
    expect(first.deferred).toBe(true);
    expect(first.sourceFailures).toBe(0);

    shouldYield.mockResolvedValue(null);
    await run();
    expect(commitmentCalls()).toBeGreaterThan(1);
  }
);

it('charges a commitment abort only to a source whose page has records', async () => {
  await localSwitch('https://two');
  await addLocalResult();
  const client = clients.get('https://one');
  if (!client) throw new Error('Missing test source');
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockRejectedValue(new GuardianHttpError(404, 'Not Found', 'account_not_found'));
  jest.mocked(midenClientProxy.getGuardianResultCommitment).mockImplementation(async () => {
    throw new WasmClientPoisonedError('realm-error');
  });

  const result = await run();
  expect(result.sourceFailures).toBe(1);
  expect(commitmentCalls()).toBe(1);
  const one = await operatorCheckpoint('https://one');
  expect(one).toMatchObject({ completed: true });
  expect(one?.failure).toBeUndefined();
});

it('defers a commitment abort of an operator the account never used only when its page has records', async () => {
  await addLocalResult();
  const client = clients.get('https://one');
  if (!client) throw new Error('Missing test source');
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockRejectedValue(new GuardianHttpError(404, 'Not Found', 'account_not_found'));
  jest.mocked(midenClientProxy.getGuardianResultCommitment).mockImplementation(async () => {
    throw new WasmClientPoisonedError('realm-error');
  });

  const result = await run();
  expect(result.sourceFailures).toBe(0);
  expect(result.deferredSources).toBe(1);
  expect(commitmentCalls()).toBe(1);
  const one = await operatorCheckpoint('https://one');
  expect(one).toMatchObject({ completed: true });
  expect(one?.failure).toBeUndefined();
  const two = await twoCheckpoint();
  expect(two).toMatchObject({ failure: 'network', completed: false, abortedDecodePasses: 1 });
  expect(two?.deferredFailurePasses).toBeUndefined();
});

it('completes an operator the account never used empty after MAX_ABORTED_DECODE_PASSES sessions of local decode aborts', async () => {
  await addLocalResult();
  const one = clients.get('https://one');
  if (!one) throw new Error('Missing test source');
  jest
    .spyOn(one, 'getDeltaHistory')
    .mockReset()
    .mockRejectedValue(new GuardianHttpError(404, 'Not Found', 'account_not_found'));
  serveEveryPass('https://two', { entries: [entry(3)] });
  jest.mocked(midenClientProxy.getGuardianResultCommitment).mockImplementation(async () => {
    throw new OperationAbortedError('op-1', 'deadline');
  });
  for (let session = 1; session <= 5; session++) {
    if (session > 1) forgetUnsupportedHistorySources();
    expect(await run()).toMatchObject({ sourceFailures: 0, deferredSources: 1 });
    const checkpoint = await twoCheckpoint();
    expect(checkpoint).toMatchObject({ completed: false, failure: 'network', abortedDecodePasses: session });
    expect(checkpoint?.deferredFailurePasses).toBeUndefined();
  }
  forgetUnsupportedHistorySources();
  expect(await run()).toMatchObject({ sourceFailures: 0, deferredSources: 0 });
  expect(await twoCheckpoint()).toMatchObject({ completed: true, abortedDecodePasses: 6 });
  const two = clients.get('https://two');
  if (!two) throw new Error('Missing test source');
  expect(two.getDeltaHistory).toHaveBeenCalledTimes(6);

  forgetUnsupportedHistorySources();
  await run();
  expect(two.getDeltaHistory).toHaveBeenCalledTimes(6);
});

// Operator one serves nothing, so only two's page has records and reaches the commitment decode.
const decodeOnlyTwo = async () => {
  await addLocalResult();
  const one = clients.get('https://one');
  if (!one) throw new Error('Missing test source');
  jest
    .spyOn(one, 'getDeltaHistory')
    .mockReset()
    .mockRejectedValue(new GuardianHttpError(404, 'Not Found', 'account_not_found'));
};

it('does not charge a decode abort that settles after a lock to the new session', async () => {
  await decodeOnlyTwo();
  serveEveryPass('https://two', { entries: [entry(3)] });
  let calls = 0;
  jest.mocked(midenClientProxy.getGuardianResultCommitment).mockImplementation(async () => {
    if (calls++ === 0) forgetUnsupportedHistorySources();
    throw new WasmClientPoisonedError('realm-error');
  });
  expect(await run()).toMatchObject({ sourceFailures: 0, deferredSources: 1 });
  expect(await twoCheckpoint()).toMatchObject({ completed: false, failure: 'network' });
  expect((await twoCheckpoint())?.abortedDecodePasses).toBeUndefined();

  await run();
  expect(commitmentCalls()).toBe(2);
  expect((await twoCheckpoint())?.abortedDecodePasses).toBe(1);
});

// Two's request fails on both attempts in the first session and is answered with entry 3 from then on.
const failTwoOnceThenServe = () => {
  const client = clients.get('https://two');
  if (!client) throw new Error('Missing test source');
  let requests = 0;
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockImplementation(async () => {
      if (requests++ < 2) throw new Error('offline');
      return { entries: [entry(3)] };
    });
};

it('keeps the two counts apart', async () => {
  await decodeOnlyTwo();
  failTwoOnceThenServe();
  jest.mocked(midenClientProxy.getGuardianResultCommitment).mockImplementation(async () => {
    throw new OperationAbortedError('op-1', 'deadline');
  });
  expect(await run()).toMatchObject({ sourceFailures: 0, deferredSources: 1 });
  expect(await twoCheckpoint()).toMatchObject({ failure: 'network', deferredFailurePasses: 1 });
  expect((await twoCheckpoint())?.abortedDecodePasses).toBeUndefined();

  forgetUnsupportedHistorySources();
  expect(await run()).toMatchObject({ sourceFailures: 0, deferredSources: 1 });
  expect(commitmentCalls()).toBe(1);
  expect(await twoCheckpoint()).toMatchObject({ failure: 'network', deferredFailurePasses: 1, abortedDecodePasses: 1 });
});

it('resets both counts after a served page', async () => {
  await decodeOnlyTwo();
  failTwoOnceThenServe();
  let calls = 0;
  jest.mocked(midenClientProxy.getGuardianResultCommitment).mockImplementation(async () => {
    if (calls++ === 0) throw new OperationAbortedError('op-1', 'deadline');
    return 'commitment-3';
  });
  await run();
  forgetUnsupportedHistorySources();
  await run();
  expect(await twoCheckpoint()).toMatchObject({ deferredFailurePasses: 1, abortedDecodePasses: 1 });

  forgetUnsupportedHistorySources();
  expect(await run()).toMatchObject({ sourceFailures: 0, deferredSources: 0 });
  const two = await twoCheckpoint();
  expect(two).toMatchObject({ completed: true });
  expect(two?.failure).toBeUndefined();
  expect(two?.deferredFailurePasses).toBeUndefined();
  expect(two?.abortedDecodePasses).toBeUndefined();
});

it('asks a source whose decode aborted again in the session a lock started while it ran', async () => {
  await localSwitch('https://two');
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
  abortDecodeOf('3', () => new WasmClientPoisonedError('realm-error'), forgetUnsupportedHistorySources);
  const first = await run();
  expect(first.deferred).toBe(false);
  expect(first.sourceFailures).toBe(1);

  const second = await run();
  expect(decodesOf('3')).toBe(2);
  expect(second.sourceFailures).toBe(1);
});

it('asks an operator the account never used whose decode aborted again in the session a lock started while it ran', async () => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
  abortDecodeOf('3', () => new WasmClientPoisonedError('realm-error'), forgetUnsupportedHistorySources);
  const first = await run();
  expect(first).toMatchObject({ deferred: false, sourceFailures: 0, deferredSources: 1 });
  expect((await twoCheckpoint())?.abortedDecodePasses).toBeUndefined();
  expect((await twoCheckpoint())?.deferredFailurePasses).toBeUndefined();

  await run();
  expect(decodesOf('3')).toBe(2);
  expect((await twoCheckpoint())?.abortedDecodePasses).toBe(1);
  expect((await twoCheckpoint())?.deferredFailurePasses).toBeUndefined();
});

it.each(aborts)(
  'asks a source whose commitment decode aborted again in the session a lock started while it ran (%s)',
  async (_kind, make) => {
    await addLocalResult();
    serveEveryPass('https://one', { entries: [entry(2)] });
    serveEveryPass('https://two', { entries: [entry(2), entry(3)] });
    let calls = 0;
    jest.mocked(midenClientProxy.getGuardianResultCommitment).mockImplementation(async () => {
      if (calls++ === 0) forgetUnsupportedHistorySources();
      throw make();
    });
    const first = await run();
    expect(first.deferred).toBe(false);
    expect(first.sourceFailures).toBeGreaterThanOrEqual(1);

    const before = commitmentCalls();
    await run();
    expect(commitmentCalls()).toBeGreaterThan(before);
  }
);

it.each<[string, DeltaObject]>([
  ['no summary', { ...delta(3), deltaPayload: {} } as unknown as DeltaObject],
  [
    'a null summary',
    { ...delta(3), deltaPayload: { txSummary: { data: null }, signatures: [] } } as unknown as DeltaObject
  ],
  [
    'an empty summary',
    { ...delta(3), deltaPayload: { txSummary: { data: '' }, signatures: [] } } as unknown as DeltaObject
  ],
  ['no payload', { ...delta(3), deltaPayload: undefined } as unknown as DeltaObject]
])(
  'counts a delta with %s as invalid data once per session, up to the cap, without decoding it',
  async (_kind, served) => {
    const client = source('https://two', []);
    jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
    jest.spyOn(client, 'getDelta').mockResolvedValue(served);
    const first = await run();
    expect(first.sourceFailures).toBe(1);
    expect(first.failed).toBeUndefined();
    expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });

    forgetUnsupportedHistorySources();
    const second = await run();
    expect(second.sourceFailures).toBe(1);
    expect(second.failed).toBeUndefined();
    expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 2 });

    forgetUnsupportedHistorySources();
    expect(await run()).toEqual({ deferred: false, sourceFailures: 1, restored: 2, failed: true, deferredSources: 0 });
    expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 3, terminal: true });
    const decoded = jest
      .mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates)
      .mock.calls.map(([value]) => value);
    expect(decoded).toEqual(['2', '1']);
  }
);

/** Runs three sessions and expects https://two counted as invalid data once in each, until the cap ends the pass. */
const expectInvalidDataUpToTheCap = async () => {
  for (const invalidDataPasses of [1, 2]) {
    const result = await run();
    expect(result.sourceFailures).toBe(1);
    expect(result.failed).toBeUndefined();
    expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses });
    forgetUnsupportedHistorySources();
  }
  expect(await run()).toEqual({ deferred: false, sourceFailures: 1, restored: 2, failed: true, deferredSources: 0 });
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 3, terminal: true });
};

// eslint-disable-next-line jest/expect-expect -- assertions live in expectInvalidDataUpToTheCap
it.each<[string, DeltaObject]>([
  ['no status', { ...delta(3), status: undefined } as unknown as DeltaObject],
  [
    'a numeric canonical timestamp',
    { ...delta(3), status: { status: 'canonical', timestamp: 2024 } } as unknown as DeltaObject
  ]
])('counts a delta with %s as invalid data once per session, up to the cap', async (_kind, served) => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
  jest.spyOn(client, 'getDelta').mockResolvedValue(served);
  await expectInvalidDataUpToTheCap();
});

it.each([undefined, 1.5])(
  'counts a page whose entry has the nonce %p as invalid data once per session, before any delta request',
  async nonce => {
    const client = source('https://two', []);
    const served = { ...entry(3), nonce } as unknown as HistoryEntry;
    jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [served] });
    await expectInvalidDataUpToTheCap();
    expect(client.getDelta).not.toHaveBeenCalled();
  }
);

it('counts a page whose next cursor is not a string as invalid data, without saving the cursor', async () => {
  const client = source('https://two', []);
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockResolvedValueOnce({ entries: [entry(3)], nextCursor: 7 } as unknown as HistoryPage)
    .mockResolvedValue({ entries: [] });
  const result = await run();
  expect(result.sourceFailures).toBe(1);
  expect(result.failed).toBeUndefined();
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });
  expect((await twoCheckpoint())?.cursor).toBeUndefined();
  expect(client.getDelta).not.toHaveBeenCalled();
  expect(await operatorCheckpoint('https://one')).toMatchObject({ completed: true });
});

it.each<[string, (client: GuardianHttpClient) => void]>([
  [
    'the delta names another account',
    client => {
      jest.spyOn(client, 'getDelta').mockResolvedValue({ ...delta(3), accountId: 'other' });
    }
  ],
  ['its summary fails its decode', () => failDecodeOf('3')]
])(
  'records invalid data from an entry requested after a lock in the session the lock started, when %s',
  async (_kind, fail) => {
    const client = source('https://two', []);
    jest
      .spyOn(client, 'getDeltaHistory')
      .mockResolvedValue({ entries: [entry(3)] })
      .mockImplementationOnce(async () => {
        forgetUnsupportedHistorySources();
        return { entries: [entry(3)] };
      });
    fail(client);
    expect((await run()).sourceFailures).toBe(1);
    expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });

    expect((await run()).sourceFailures).toBe(1);
    expect(client.getDeltaHistory).toHaveBeenCalledTimes(1);
    expect(client.getDelta).toHaveBeenCalledTimes(1);
    expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });
  }
);

it('does not record invalid data from an entry that settles after a lock in the session the lock started', async () => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
  jest
    .spyOn(client, 'getDelta')
    .mockResolvedValue({ ...delta(3), accountId: 'other' })
    .mockImplementationOnce(async () => {
      forgetUnsupportedHistorySources();
      return { ...delta(3), accountId: 'other' };
    });
  expect((await run()).sourceFailures).toBe(1);
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });

  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 2 });
});

it('records invalid data from an entry retry issued after a lock in the session the lock started', async () => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
  let attempts = 0;
  jest.spyOn(client, 'getDelta').mockImplementation(async () => {
    if (attempts++ === 0) {
      forgetUnsupportedHistorySources();
      throw new GuardianHttpError(503, 'Unavailable', 'network');
    }
    return { ...delta(3), accountId: 'other' };
  });
  expect((await run()).sourceFailures).toBe(1);
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });

  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(1);
  expect(client.getDelta).toHaveBeenCalledTimes(2);
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });
});

it('counts a saved cursor over the bound once per session', async () => {
  await saveCheckpoint('https://two', { cursor: 'x'.repeat(MAX_HISTORY_CURSOR_LENGTH + 1) });
  const client = clients.get('https://two');
  if (!client) throw new Error('Missing test source');
  expect((await run()).sourceFailures).toBe(1);
  expect(client.getDeltaHistory).not.toHaveBeenCalled();
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });

  expect((await run()).sourceFailures).toBe(1);
  expect(await twoCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });
});

it('asks a deferred operator again in the next session and restores what it serves then', async () => {
  const client = source('https://two', []);
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockRejectedValueOnce(new GuardianHttpError(404, 'Not Found', ''))
    .mockResolvedValueOnce({ entries: [entry(3)] });
  expect((await run()).deferredSources).toBe(1);
  forgetUnsupportedHistorySources();
  expect(await run()).toEqual({ deferred: false, sourceFailures: 0, restored: 3, deferredSources: 0 });
  expect(await transactions.count()).toBe(3);
  expect(await twoCheckpoint()).toMatchObject({ completed: true });
  expect((await twoCheckpoint())?.failure).toBeUndefined();
});

it('counts the same answer from the current operator as a failed source', async () => {
  const client = clients.get('https://one');
  if (!client) throw new Error('Missing test source');
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockRejectedValue(new GuardianHttpError(404, 'Not Found', ''));
  const result = await run();
  expect(result.sourceFailures).toBe(1);
  expect(result.deferredSources).toBe(0);
});

it('fails the current operator while it serves no history, once per session, and stops at the cap', async () => {
  const client = clients.get('https://one');
  if (!client) throw new Error('Missing test source');
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockRejectedValue(new GuardianHttpError(404, 'Not Found', ''));
  const oneCheckpoint = () => operatorCheckpoint('https://one');
  const first = await run();
  expect(first.sourceFailures).toBe(1);
  expect(first.failed).toBeUndefined();
  expect(await oneCheckpoint()).toMatchObject({ failure: 'unsupported', unsupportedPasses: 1, completed: false });

  // A restart in the same session counts it as failed without asking it again.
  const restart = await run();
  expect(restart.sourceFailures).toBe(1);
  expect(restart.failed).toBeUndefined();
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(1);
  expect(await oneCheckpoint()).toMatchObject({ unsupportedPasses: 1 });

  forgetUnsupportedHistorySources();
  expect((await run()).failed).toBeUndefined();
  expect(await oneCheckpoint()).toMatchObject({ unsupportedPasses: 2 });

  forgetUnsupportedHistorySources();
  expect((await run()).failed).toBe(true);
  expect(await oneCheckpoint()).toMatchObject({
    failure: 'unsupported',
    unsupportedPasses: 3,
    completed: false,
    terminal: true
  });

  // The marker stops the next session before it reads any operator or writes progress.
  forgetUnsupportedHistorySources();
  const writes = jest.mocked(reportGuardianNoteRecoveryProgress).mock.calls.length;
  expect(await run()).toEqual({ deferred: false, sourceFailures: 1, restored: 0, failed: true, deferredSources: 0 });
  expect(reportGuardianNoteRecoveryProgress).toHaveBeenCalledTimes(writes);
});

/** A createClient under which building operator two makes the rest of the run give way. */
const yieldingAtTwo = () =>
  jest.fn(async (walletAccount: WalletAccount, endpoint: string) => {
    if (endpoint === 'https://two') shouldYield.mockResolvedValue('transaction');
    return createClient(walletAccount, endpoint);
  });

const runWith = async (create: Parameters<typeof recoverGuardianHistory>[1]['createClient']) => {
  shouldYield.mockResolvedValue(null);
  return recoverGuardianHistory(account, { createClient: create, shouldYield, generation: await storedGeneration() });
};

it('asks a source whose data failed a check once per session across deferral restarts', async () => {
  const one = source('https://one', []);
  jest.spyOn(one, 'getDeltaHistory').mockResolvedValue({ entries: [], nextCursor: 'x' });
  const deferring = yieldingAtTwo();
  const oneCheckpoint = () => operatorCheckpoint('https://one');
  for (let restart = 0; restart < 3; restart++) {
    const result = await runWith(deferring);
    expect(result.deferred).toBe(true);
    expect(result.failed).toBeUndefined();
    expect(await oneCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 1 });
  }
  expect(one.getDeltaHistory).toHaveBeenCalledTimes(1);

  forgetUnsupportedHistorySources();
  expect((await runWith(deferring)).deferred).toBe(true);
  expect(one.getDeltaHistory).toHaveBeenCalledTimes(2);
  expect(await oneCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 2 });
});

// The current operator one session short of the cap, how it fails again, and its checkpoint once at the cap.
const oneShortOfTheCap: Array<
  [string, Partial<GuardianHistoryCheckpoint>, (client: GuardianHttpClient) => void, Partial<GuardianHistoryCheckpoint>]
> = [
  [
    'invalid data',
    { failure: 'invalid-data', invalidDataPasses: 2 },
    client => {
      jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [], nextCursor: 'x' });
    },
    { failure: 'invalid-data', invalidDataPasses: 3 }
  ],
  [
    'an unsupported answer',
    { failure: 'unsupported', unsupportedPasses: 2 },
    client => {
      jest.spyOn(client, 'getDeltaHistory').mockRejectedValue(new GuardianHttpError(404, 'Not Found', ''));
    },
    { failure: 'unsupported', unsupportedPasses: 3, completed: false }
  ]
];

it.each(oneShortOfTheCap)(
  'fails the pass on %s at the cap only after reading the other operators',
  async (_kind, seeded, failAgain, capped) => {
    await saveCheckpoint('https://one', seeded);
    failAgain(source('https://one', []));
    const two = clients.get('https://two');
    if (!two) throw new Error('Missing test source');
    expect(await run()).toEqual({ deferred: false, sourceFailures: 1, restored: 2, failed: true, deferredSources: 0 });
    expect(two.getDeltaHistory).toHaveBeenCalledTimes(1);
    expect(await twoCheckpoint()).toMatchObject({ completed: true });
    expect(await operatorCheckpoint('https://one')).toMatchObject({ ...capped, terminal: true });
  }
);

it.each<[string, () => void]>([
  ['in the same session', () => {}],
  ['after the next lock', forgetUnsupportedHistorySources]
])('marks a source a deferred pass capped once a later pass has read the others, %s', async (_label, between) => {
  await saveCheckpoint('https://one', { failure: 'invalid-data', invalidDataPasses: 2 });
  const one = source('https://one', []);
  jest.spyOn(one, 'getDeltaHistory').mockResolvedValue({ entries: [], nextCursor: 'x' });
  const oneCheckpoint = () => operatorCheckpoint('https://one');
  expect((await runWith(yieldingAtTwo())).deferred).toBe(true);
  expect(await oneCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 3 });
  expect((await oneCheckpoint())?.terminal).toBeUndefined();

  between();
  expect((await runWith(createClient)).failed).toBe(true);
  expect(clients.get('https://two')?.getDeltaHistory).toHaveBeenCalledTimes(1);
  expect(one.getDeltaHistory).toHaveBeenCalledTimes(1);
  expect(await oneCheckpoint()).toMatchObject({ failure: 'invalid-data', invalidDataPasses: 3, terminal: true });
});

it.each(oneShortOfTheCap)(
  'leaves %s at the cap unmarked while another source fails in that pass',
  async (_kind, seeded, failAgain, capped) => {
    await localSwitch('https://two');
    await saveCheckpoint('https://one', seeded);
    const one = source('https://one', []);
    failAgain(one);
    const two = source('https://two', []);
    jest.spyOn(two, 'getDeltaHistory').mockRejectedValue(new GuardianHttpError(503, 'Unavailable', 'network'));
    const first = await run();
    expect(first.failed).toBeUndefined();
    expect(first.sourceFailures).toBe(2);
    const unmarked = await operatorCheckpoint('https://one');
    expect(unmarked).toMatchObject(capped);
    expect(unmarked?.terminal).toBeUndefined();
    expect(await hasFailedGuardianHistory(account)).toBe(false);

    // Once the others complete, a later session marks it without asking it again.
    forgetUnsupportedHistorySources();
    jest.spyOn(two, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
    expect((await run()).failed).toBe(true);
    expect(one.getDeltaHistory).toHaveBeenCalledTimes(1);
    expect(await twoCheckpoint()).toMatchObject({ completed: true });
    expect(await operatorCheckpoint('https://one')).toMatchObject({ ...capped, terminal: true });
  }
);

it.each(oneShortOfTheCap)(
  'leaves %s at the cap unmarked while an operator the account never used defers in that pass',
  async (_kind, seeded, failAgain, capped) => {
    await saveCheckpoint('https://one', seeded);
    const one = source('https://one', []);
    failAgain(one);
    const two = source('https://two', []);
    jest.spyOn(two, 'getDeltaHistory').mockRejectedValue(new GuardianHttpError(503, 'Unavailable', 'network'));
    const first = await run();
    expect(first.failed).toBeUndefined();
    expect(first.sourceFailures).toBe(1);
    expect(first.deferredSources).toBe(1);
    const unmarked = await operatorCheckpoint('https://one');
    expect(unmarked).toMatchObject(capped);
    expect(unmarked?.terminal).toBeUndefined();
    expect(await hasFailedGuardianHistory(account)).toBe(false);

    forgetUnsupportedHistorySources();
    jest.spyOn(two, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
    expect((await run()).failed).toBe(true);
    expect(one.getDeltaHistory).toHaveBeenCalledTimes(1);
    expect(await twoCheckpoint()).toMatchObject({ completed: true });
    expect(await operatorCheckpoint('https://one')).toMatchObject({ ...capped, terminal: true });
  }
);

it('counts the same answer from an operator a local switch left as a failed source', async () => {
  await localSwitch('https://two');
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockRejectedValue(new GuardianHttpError(404, 'Not Found', ''));
  const result = await run();
  expect(result.sourceFailures).toBe(1);
  expect(result.deferredSources).toBe(0);
  expect((await twoCheckpoint())?.failure).toBe('unsupported');
});

it('counts the same answer on a later page from an operator the account used as a failed source', async () => {
  await localSwitch('https://two');
  const client = source('https://two', []);
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockResolvedValueOnce({ entries: [entry(3)], nextCursor: 'b' })
    .mockRejectedValue(new GuardianHttpError(404, 'Not Found', ''));
  const result = await run();
  expect(result.sourceFailures).toBe(1);
  expect(result.deferredSources).toBe(0);
  expect(await twoCheckpoint()).toMatchObject({ completed: false, failure: 'unsupported', cursor: 'b' });
});

it('defers the same answer on a later page from an operator the account never used', async () => {
  const client = source('https://two', []);
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockResolvedValueOnce({ entries: [entry(3)], nextCursor: 'b' })
    .mockRejectedValue(new GuardianHttpError(404, 'Not Found', ''));
  const result = await run();
  expect(result.sourceFailures).toBe(0);
  expect(result.deferredSources).toBe(1);
  expect(await twoCheckpoint()).toMatchObject({
    completed: false,
    failure: 'unsupported',
    cursor: 'b',
    deferredFailurePasses: 1
  });
});

it('does not treat a missing delta for a listed entry as an empty source', async () => {
  await localSwitch('https://two');
  const client = clients.get('https://two');
  if (!client) throw new Error('Missing test source');
  jest.spyOn(client, 'getDelta').mockRejectedValue(new GuardianHttpError(404, 'Not Found', 'account_not_found'));
  expect((await run()).sourceFailures).toBe(1);
});

it('defers a missing delta for a listed entry from an operator the account never used', async () => {
  const client = clients.get('https://two');
  if (!client) throw new Error('Missing test source');
  jest.spyOn(client, 'getDelta').mockRejectedValue(new GuardianHttpError(404, 'Not Found', 'account_not_found'));
  const result = await run();
  expect(result.sourceFailures).toBe(0);
  expect(result.deferredSources).toBe(1);
  expect(await twoCheckpoint()).toMatchObject({
    completed: false,
    failure: 'account-not-found',
    deferredFailurePasses: 1
  });
});

it('upgrades existing decoded rows and links a payback imported before its swap', async () => {
  await run();
  const oldRows = await transactions.toArray();
  for (const row of oldRows) {
    if (row.recovery) await transactions.update(row.id, { recovery: { ...row.recovery, version: 1 } });
  }
  await clearGuardianHistoryCheckpoints();
  const client = source('https://one', [{ entries: [entry(3)] }, { entries: [entry(2)] }]);
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockResolvedValueOnce({ entries: [entry(3)], nextCursor: 'swap' })
    .mockResolvedValueOnce({ entries: [entry(2)] });
  jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => ({
    ...delta(nonce),
    metadata: { proposal: { proposalType: nonce === 3 ? 'consume_notes' : 'swap' } }
  }));
  source('https://two', []);
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => ({
    summary: {
      accountId: 'account',
      inputNotes:
        encoded === '3'
          ? [
              {
                id: 'payback',
                visibility: 'public',
                recipient: 'account',
                assets: [{ faucetId: 'ieth', amount: '30' }],
                swap: { orderId: '42' }
              }
            ]
          : [],
      outputNotes:
        encoded === '2'
          ? [
              {
                id: 'order',
                visibility: 'public',
                assets: [{ faucetId: 'miden', amount: '70' }],
                swap: { orderId: '42', requestedAsset: { faucetId: 'ieth', amount: '30' } }
              }
            ]
          : []
    },
    p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
  }));
  await run();
  const rows = await transactions.toArray();
  const swap = rows.find(row => row.recovery?.nonce === 2);
  const consume = rows.find(row => row.recovery?.nonce === 3);
  expect(swap?.extraInputs).toMatchObject({ requestedFaucetId: 'ieth', requestedAmount: 30n, autoConsume: false });
  // Linked, but not closed: a recovered order's close is its lineage's on the node (#1487).
  expect(swap?.extraInputs.settledAt).toBeUndefined();
  expect(consume?.extraInputs).toMatchObject({ swapOrderTxId: swap?.id, swapSettleKind: 'settle' });
  expect(rows).toHaveLength(3);
  expect(swap?.id).toBe(oldRows.find(row => row.recovery?.nonce === 2)?.id);
});

// The account's own order (nonce 2) and, when `reclaimNonce` is given, a custom transaction that takes it back.
function serveOrderHistory(reclaimNonce?: number) {
  const entries = reclaimNonce === undefined ? [entry(2)] : [entry(reclaimNonce), entry(2)];
  jest.spyOn(source('https://one', [{ entries }]), 'getDelta').mockImplementation(async (_account, nonce) => ({
    ...delta(nonce),
    metadata: { proposal: { proposalType: nonce === reclaimNonce ? 'custom_transaction' : 'swap' } }
  }));
  source('https://two', []);
  const orderNote: GuardianHistoryNote = {
    id: 'order',
    visibility: 'public',
    sender: 'account',
    assets: [{ faucetId: 'miden', amount: '70' }],
    swap: { orderId: '42', requestedAsset: { faucetId: 'ieth', amount: '30' } }
  };
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => ({
    summary: {
      accountId: 'account',
      inputNotes: encoded === String(reclaimNonce) ? [orderNote] : [],
      outputNotes: encoded === '2' ? [orderNote] : []
    },
    p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
  }));
}

// Version 4 recorded a custom transaction that reclaims the account's own order as an execute.
const PRE_RECLAIM_HISTORY_VERSION = 4;

it('derives a version-4 custom transaction reclaiming an own order again, as the reclaim linked to its order', async () => {
  serveOrderHistory(3);
  await run();
  const first = await transactions.toArray();
  const reclaim = first.find(row => row.recovery?.nonce === 3);
  const order = first.find(row => row.recovery?.nonce === 2);
  if (!reclaim?.recovery || !order?.recovery) throw new Error('Missing recovered rows');
  // The rows as version 4 stored them: the reclaim an unlinked execute, the order with no reclaim stamp.
  await transactions.put({
    ...reclaim,
    type: 'execute',
    extraInputs: undefined,
    recovery: { ...reclaim.recovery, version: PRE_RECLAIM_HISTORY_VERSION }
  });
  await transactions.put({
    ...order,
    extraInputs: { ...order.extraInputs, reclaimedAt: undefined },
    recovery: { ...order.recovery, version: PRE_RECLAIM_HISTORY_VERSION }
  });
  await clearGuardianHistoryCheckpoints();
  serveOrderHistory(3);

  await run();

  const upgraded = await transactions.get(reclaim.id);
  expect(upgraded).toMatchObject({
    type: 'consume',
    extraInputs: { swapOrderTxId: order.id, swapSettleKind: 'reclaim' },
    recovery: { version: GUARDIAN_HISTORY_VERSION }
  });
  expect((await transactions.get(order.id))?.extraInputs.reclaimedAt).toBeUndefined();
  expect(await transactions.count()).toBe(2);
});

it('keeps the local settlement stamps of a recovered swap row it derives again, and their lineage record', async () => {
  serveOrderHistory();
  await run();
  const order = (await transactions.toArray()).find(row => row.recovery?.nonce === 2);
  if (!order?.recovery) throw new Error('Missing recovered order');
  await transactions.put({
    ...order,
    extraInputs: { ...order.extraInputs, expiryTriggeredAt: 150, settledAt: 160, lineageClosedAt: 160 },
    recovery: { ...order.recovery, version: GUARDIAN_HISTORY_VERSION - 1 }
  });
  await clearGuardianHistoryCheckpoints();
  serveOrderHistory();

  await run();

  const upgraded = await transactions.get(order.id);
  expect(upgraded?.recovery?.version).toBe(GUARDIAN_HISTORY_VERSION);
  expect(upgraded?.extraInputs).toMatchObject({
    orderId: '42',
    expiryTriggeredAt: 150,
    settledAt: 160,
    lineageClosedAt: 160
  });
  expect(upgraded && recoveredSwapOrderRef(upgraded)).toBeUndefined();
});

// The pre-fix recovery reconcile stamped settledAt from a linked payout with no lineage read: an upgrade keeps it, and
// it stays provisional, so the order is still tracked and its next lineage read decides it (#1487).
it('keeps a settlement stamp no lineage read recorded through an upgrade, with the order still tracked', async () => {
  serveOrderHistory();
  await run();
  const order = (await transactions.toArray()).find(row => row.recovery?.nonce === 2);
  if (!order?.recovery) throw new Error('Missing recovered order');
  await transactions.put({
    ...order,
    extraInputs: { ...order.extraInputs, settledAt: 160 },
    recovery: { ...order.recovery, version: GUARDIAN_HISTORY_VERSION - 1 }
  });
  await clearGuardianHistoryCheckpoints();
  serveOrderHistory();

  await run();

  const upgraded = await transactions.get(order.id);
  expect(upgraded?.recovery?.version).toBe(GUARDIAN_HISTORY_VERSION);
  expect(upgraded?.extraInputs.settledAt).toBe(160);
  expect(upgraded?.extraInputs.lineageClosedAt).toBeUndefined();
  expect(upgraded && recoveredSwapOrderRef(upgraded)).toEqual(
    expect.objectContaining({ noteId: 'order', provisionalClosure: true })
  );
});

// A Cancel moves the order's expiry forward and the order tracking records a spent order note; both are this wallet's
// own record of the order (#1487).
it("keeps a recovered swap row's Cancel expiry and spent-note stamp when it derives the row again", async () => {
  serveOrderHistory();
  await run();
  const order = (await transactions.toArray()).find(row => row.recovery?.nonce === 2);
  if (!order?.recovery) throw new Error('Missing recovered order');
  await transactions.put({
    ...order,
    extraInputs: { ...order.extraInputs, expiresAt: 150, expiryTriggeredAt: 150, orderNoteSpentAt: 170 },
    recovery: { ...order.recovery, version: GUARDIAN_HISTORY_VERSION - 1 }
  });
  await clearGuardianHistoryCheckpoints();
  serveOrderHistory();

  await run();

  const upgraded = await transactions.get(order.id);
  expect(upgraded?.recovery?.version).toBe(GUARDIAN_HISTORY_VERSION);
  expect(upgraded?.extraInputs).toMatchObject({ expiresAt: 150, expiryTriggeredAt: 150, orderNoteSpentAt: 170 });
});

// The remainder a partial fill left is what the order's Cancel returns: losing it on an upgrade sent settlement back
// to the spent order note (#1487).
it("keeps a recovered swap row's recorded remainder when it derives the row again, so it still names its tip", async () => {
  serveOrderHistory();
  await run();
  const order = (await transactions.toArray()).find(row => row.recovery?.nonce === 2);
  if (!order?.recovery) throw new Error('Missing recovered order');
  const recoveredTip = { noteId: 'remainder-1', depth: 1, remainingOffered: 24n };
  const recoveredCheckpoint = { noteId: 'remainder-17', depth: 17 };
  await transactions.put({
    ...order,
    extraInputs: { ...order.extraInputs, recoveredTip, recoveredCheckpoint },
    recovery: { ...order.recovery, version: GUARDIAN_HISTORY_VERSION - 1 }
  });
  await clearGuardianHistoryCheckpoints();
  serveOrderHistory();

  await run();

  const upgraded = await transactions.get(order.id);
  expect(upgraded?.recovery?.version).toBe(GUARDIAN_HISTORY_VERSION);
  expect(upgraded?.extraInputs?.recoveredTip).toEqual(recoveredTip);
  expect(upgraded?.extraInputs?.recoveredCheckpoint).toEqual(recoveredCheckpoint);
  expect(upgraded && recoveredSwapOrderRef(upgraded)).toEqual(
    expect.objectContaining({ tipNoteId: 'remainder-1', tipDepth: 1, tipOfferedAmount: 24n })
  );
});

// The page snapshot is read at its first save; swap tracking and Cancel can write the same rows while later entries
// decode and import, so each write must start from the row as stored then (F-003).
it('writes a recovered row from the row as stored, not from the page snapshot, when it changed mid-page', async () => {
  serveOrderHistory(3);
  await run();
  const first = await transactions.toArray();
  const reclaim = first.find(row => row.recovery?.nonce === 3);
  const order = first.find(row => row.recovery?.nonce === 2);
  if (!reclaim?.recovery || !order?.recovery) throw new Error('Missing recovered rows');
  await transactions.put({ ...reclaim, extraInputs: { ...reclaim.extraInputs, swapOrderTxId: undefined } });
  await transactions.put({ ...order, recovery: { ...order.recovery, version: GUARDIAN_HISTORY_VERSION - 1 } });
  await clearGuardianHistoryCheckpoints();
  serveOrderHistory(3);
  const decodeOrder = jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).getMockImplementation();
  if (!decodeOrder) throw new Error('Missing order decode');
  const recoveredTip = { noteId: 'remainder-1', depth: 1, remainingOffered: 24n };
  // The reclaim is the page's first entry, so its save reads the snapshot; these writes land before the final flush.
  jest
    .mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates)
    .mockImplementation(async (encoded, accountId, bound) => {
      if (encoded === '2') {
        await transactions.update(order.id, { 'extraInputs.recoveredTip': recoveredTip });
        await transactions.update(reclaim.id, { 'extraInputs.destinationAddress': 'keep' });
      }
      return decodeOrder(encoded, accountId, bound);
    });
  await run();

  const upgraded = await transactions.get(order.id);
  expect(upgraded?.recovery?.version).toBe(GUARDIAN_HISTORY_VERSION);
  expect(upgraded?.extraInputs.recoveredTip).toEqual(recoveredTip);
  const consume = await transactions.get(reclaim.id);
  expect(consume?.extraInputs).toMatchObject({ swapOrderTxId: order.id, swapSettleKind: 'reclaim' });
  expect(consume?.extraInputs.destinationAddress).toBe('keep');
});

// Rows are saved per entry, so the restored count follows each save rather than the end of the page (F-004).
it('counts a saved row in the restored total when a later entry of its page stops recovery', async () => {
  source('https://one', [{ entries: [entry(3), entry(2)] }]);
  source('https://two', []);
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => {
    if (encoded === '2') throw new GuardianHistoryFeeUnavailableError();
    return {
      summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
      p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
    };
  });
  const result = await run();
  expect(result.failed).toBe(true);
  expect(await transactions.count()).toBe(1);
  expect(result.restored).toBe(1);
  expect((await operatorCheckpoint('https://one'))?.restored).toBe(0);
});

it('counts a saved row in the restored total when a lock after its save defers the page', async () => {
  source('https://one', [{ entries: [entry(3), entry(2)] }]);
  source('https://two', []);
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => {
    if (encoded === '2') {
      shouldYield.mockResolvedValue('wallet locked');
    }
    return {
      summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
      p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
    };
  });
  const result = await run();
  expect(result.deferred).toBe(true);
  expect(await transactions.count()).toBe(1);
  expect(result.restored).toBe(1);
});

it('stops recovery and retains the failure when fee metadata is unavailable', async () => {
  jest
    .mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates)
    .mockRejectedValueOnce(new GuardianHistoryFeeUnavailableError());
  expect((await run()).sourceFailures).toBe(1);
  const checkpoint = Object.values((await readGuardianHistoryState()).checkpoints).find(
    value => value.operator === 'https://one'
  );
  expect(checkpoint?.completed).toBe(false);
  expect(checkpoint?.failure).toBe('fee-metadata');
  expect(checkpoint?.feeScope).toBe('rpc-a|testnet');
  createClient.mockClear();
  expect((await run()).failed).toBe(true);
  expect(createClient).not.toHaveBeenCalled();
  expect(await transactions.count()).toBe(0);
});

it('defers a fee-unavailable stop whose decode was interrupted', async () => {
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementationOnce(async () => {
    shouldYield.mockResolvedValue('wallet locked');
    throw new GuardianHistoryFeeUnavailableError();
  });
  expect((await run()).deferred).toBe(true);
  expect((await operatorCheckpoint('https://one'))?.failure).not.toBe('fee-metadata');
});

it('files a fee-unavailable stop against the node read before its decode', async () => {
  jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementationOnce(async () => {
    mockFeeScope = 'rpc-b|testnet';
    throw new GuardianHistoryFeeUnavailableError();
  });
  expect((await run()).failed).toBe(true);
  expect((await operatorCheckpoint('https://one'))?.feeScope).toBe('rpc-a|testnet');
});

// A save the storage layer refuses (the generation moved under it) must not leave a terminal or failed source behind.
const actualSave =
  jest.requireActual<typeof import('../guardian/history-storage')>(
    '../guardian/history-storage'
  ).saveGuardianHistoryCheckpoint;
const refuseSavesOf = (failure: GuardianHistoryCheckpoint['failure']) => {
  const save = jest.mocked(saveGuardianHistoryCheckpoint);
  save.mockImplementation(async (generation, checkpoint, shouldPersist) =>
    checkpoint.failure === failure ? false : actualSave(generation, checkpoint, shouldPersist)
  );
  return { mockRestore: () => save.mockImplementation(actualSave) };
};

it('defers a fee-unavailable stop whose checkpoint save is refused', async () => {
  const save = refuseSavesOf('fee-metadata');
  try {
    jest
      .mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates)
      .mockRejectedValueOnce(new GuardianHistoryFeeUnavailableError());
    expect((await run()).deferred).toBe(true);
  } finally {
    save.mockRestore();
  }
});

it('defers a source failure whose checkpoint save is refused', async () => {
  const save = refuseSavesOf('network');
  try {
    const client = clients.get('https://two');
    if (!client) throw new Error('Missing test source');
    jest.spyOn(client, 'getDeltaHistory').mockReset().mockRejectedValue(new Error('offline'));
    expect((await run()).deferred).toBe(true);
  } finally {
    save.mockRestore();
  }
});

it('defers a failure of an operator the account used whose checkpoint save is refused', async () => {
  await localSwitch('https://two');
  const save = refuseSavesOf('network');
  try {
    const client = clients.get('https://two');
    if (!client) throw new Error('Missing test source');
    jest.spyOn(client, 'getDeltaHistory').mockReset().mockRejectedValue(new Error('offline'));
    expect((await run()).deferred).toBe(true);
  } finally {
    save.mockRestore();
  }
});

it('defers a built-in operator the account never used while it is unreachable, then completes it empty', async () => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockRejectedValue(new Error('offline'));
  for (const deferredFailurePasses of [1, 2]) {
    expect(await run()).toEqual({ deferred: false, sourceFailures: 0, restored: 2, deferredSources: 1 });
    expect(await twoCheckpoint()).toMatchObject({ completed: false, failure: 'network', deferredFailurePasses });
    forgetUnsupportedHistorySources();
  }
  expect(await run()).toMatchObject({ deferred: false, sourceFailures: 0, deferredSources: 0 });
  expect(await twoCheckpoint()).toMatchObject({ completed: true, deferredFailurePasses: 3 });

  forgetUnsupportedHistorySources();
  createClient.mockClear();
  await run();
  expect(createClient.mock.calls.map(call => call[1])).not.toContain('https://two');
});

it('asks such an operator once per session', async () => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockRejectedValue(new Error('offline'));
  await run();
  createClient.mockClear();
  expect((await run()).deferredSources).toBe(1);
  expect(createClient.mock.calls.map(call => call[1])).not.toContain('https://two');
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
  expect((await twoCheckpoint())?.deferredFailurePasses).toBe(1);
});

it('keeps retrying the current operator every session', async () => {
  const client = source('https://one', []);
  jest.spyOn(client, 'getDeltaHistory').mockRejectedValue(new Error('offline'));
  for (let session = 1; session <= 3; session++) {
    const result = await run();
    expect(result.sourceFailures).toBe(1);
    expect(result.deferredSources).toBe(0);
    expect(client.getDeltaHistory).toHaveBeenCalledTimes(2 * session);
    const one = await operatorCheckpoint('https://one');
    expect(one).toMatchObject({ completed: false, failure: 'network' });
    expect(one?.deferredFailurePasses).toBeUndefined();
    forgetUnsupportedHistorySources();
  }
});

it('starts the count again after the operator answers', async () => {
  const client = source('https://two', []);
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockRejectedValueOnce(new Error('offline'))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ entries: [entry(3)] });
  expect((await run()).deferredSources).toBe(1);
  expect((await twoCheckpoint())?.deferredFailurePasses).toBe(1);

  forgetUnsupportedHistorySources();
  expect(await run()).toEqual({ deferred: false, sourceFailures: 0, restored: 3, deferredSources: 0 });
  const two = await twoCheckpoint();
  expect(two).toMatchObject({ completed: true });
  expect(two?.failure).toBeUndefined();
  expect(two?.deferredFailurePasses).toBeUndefined();
});

it('counts again from a page that succeeds', async () => {
  const client = source('https://two', []);
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockRejectedValueOnce(new Error('offline'))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ entries: [entry(3)], nextCursor: 'b' })
    .mockRejectedValue(new Error('offline'));
  await run();
  expect((await twoCheckpoint())?.deferredFailurePasses).toBe(1);

  forgetUnsupportedHistorySources();
  expect((await run()).deferredSources).toBe(1);
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(5);
  expect(await twoCheckpoint()).toMatchObject({ cursor: 'b', deferredFailurePasses: 1 });
});

it('charges a failure to the session its retry was issued in', async () => {
  const client = source('https://two', []);
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockImplementationOnce(async () => {
      forgetUnsupportedHistorySources();
      throw new GuardianHttpError(503, 'Unavailable', 'network');
    })
    .mockRejectedValue(new Error('offline'));
  expect((await run()).deferredSources).toBe(1);
  expect((await twoCheckpoint())?.deferredFailurePasses).toBe(1);

  createClient.mockClear();
  expect((await run()).deferredSources).toBe(1);
  expect(createClient.mock.calls.map(call => call[1])).not.toContain('https://two');
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
  expect((await twoCheckpoint())?.deferredFailurePasses).toBe(1);
});

it('charges a failure that settles after a lock to the session it was asked in', async () => {
  const client = source('https://two', []);
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockImplementationOnce(async () => {
      forgetUnsupportedHistorySources();
      throw new GuardianHttpError(401, 'Unauthorized', 'auth');
    })
    .mockRejectedValue(new GuardianHttpError(401, 'Unauthorized', 'auth'));
  await run();
  expect(await twoCheckpoint()).toMatchObject({ failure: 'authentication', deferredFailurePasses: 1 });

  await run();
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
  expect((await twoCheckpoint())?.deferredFailurePasses).toBe(2);

  await run();
  expect(client.getDeltaHistory).toHaveBeenCalledTimes(2);
  expect((await twoCheckpoint())?.deferredFailurePasses).toBe(2);
});

it('defers an operator the account never used without spending its count when the fee lookup fails', async () => {
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
  failDecodeOf('3', new GuardianHistoryFeeLookupError());
  for (let session = 0; session < 3; session++) {
    expect(await run()).toMatchObject({ deferred: false, sourceFailures: 0, deferredSources: 1 });
    const two = await twoCheckpoint();
    expect(two).toMatchObject({ completed: false, failure: 'network' });
    expect(two?.deferredFailurePasses).toBeUndefined();
    forgetUnsupportedHistorySources();
  }
});

it('keeps a failed fee lookup a source failure for an operator the account used', async () => {
  await localSwitch('https://two');
  const client = source('https://two', []);
  jest.spyOn(client, 'getDeltaHistory').mockResolvedValue({ entries: [entry(3)] });
  failDecodeOf('3', new GuardianHistoryFeeLookupError());
  for (let session = 0; session < 3; session++) {
    expect(await run()).toMatchObject({ deferred: false, sourceFailures: 1, deferredSources: 0 });
    forgetUnsupportedHistorySources();
  }
});

it('asks for the fee again once the wallet points at another node', async () => {
  jest
    .mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates)
    .mockRejectedValueOnce(new GuardianHistoryFeeUnavailableError());
  expect((await run()).failed).toBe(true);
  expect(await hasFailedGuardianHistory(account)).toBe(true);
  expect(await terminalGuardianHistoryGeneration(account)).toBe((await readGuardianHistoryState()).generation);

  mockFeeScope = 'rpc-b|testnet';
  expect(await hasFailedGuardianHistory(account)).toBe(false);
  expect(await terminalGuardianHistoryGeneration(account)).toBeNull();
  source('https://one', [{ entries: [entry(2)], nextCursor: 'next' }, { entries: [entry(1)] }]);
  createClient.mockClear();
  const result = await run();
  expect(result.failed).toBeUndefined();
  expect(result.sourceFailures).toBe(0);
  expect(createClient.mock.calls.map(call => call[1])).toContain('https://one');
  expect(await transactions.count()).toBe(3);
  const checkpoint = await operatorCheckpoint('https://one');
  expect(checkpoint).toMatchObject({ completed: true });
  expect(checkpoint?.failure).toBeUndefined();
  expect(checkpoint?.feeScope).toBeUndefined();
});

it.each<[string, Partial<GuardianHistoryCheckpoint>]>([
  ['saved before fee answers recorded their node', {}],
  ['saved by another history version', { feeScope: 'rpc-a|testnet', version: GUARDIAN_HISTORY_VERSION - 1 }]
])('does not stop on a fee checkpoint %s', async (_label, fields) => {
  const { generation } = await readGuardianHistoryState();
  await saveGuardianHistoryCheckpoint(generation, {
    id: historyCheckpointId('testnet', 'account', 'https://one'),
    network: 'testnet',
    accountId: 'account',
    operator: 'https://one',
    version: GUARDIAN_HISTORY_VERSION,
    seenCursors: [],
    completed: false,
    restored: 0,
    failure: 'fee-metadata',
    ...fields
  });
  expect(await hasFailedGuardianHistory(account)).toBe(false);
});

it.each<[string, Partial<GuardianHistoryCheckpoint>]>([
  ['an unsupported answer', { failure: 'unsupported', unsupportedPasses: 3, completed: false }],
  ['invalid data', { failure: 'invalid-data', invalidDataPasses: 3 }]
])('stops on %s at the cap only once a pass has marked it terminal', async (_kind, capped) => {
  await saveCheckpoint('https://one', { ...capped, terminal: true });
  expect(await hasFailedGuardianHistory(account)).toBe(true);
  expect(await terminalGuardianHistoryGeneration(account)).toBe((await readGuardianHistoryState()).generation);
  await saveCheckpoint('https://one', capped);
  expect(await hasFailedGuardianHistory(account)).toBe(false);
  expect(await terminalGuardianHistoryGeneration(account)).toBeNull();
  await saveOlderVersionCheckpoint('https://one', { ...capped, terminal: true });
  expect(await hasFailedGuardianHistory(account)).toBe(false);
  expect(await terminalGuardianHistoryGeneration(account)).toBeNull();
});

const saveOlderVersionCheckpoint = (operator: string, fields: Partial<GuardianHistoryCheckpoint>) =>
  saveCheckpoint(operator, { version: GUARDIAN_HISTORY_VERSION - 1, ...fields });

it('starts fresh over a checkpoint of another history version, so a fee failure saves one the stop matches', async () => {
  await saveOlderVersionCheckpoint('https://one', { failure: 'fee-metadata', feeScope: 'rpc-a|testnet' });
  const decode = jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates);
  decode.mockRejectedValueOnce(new GuardianHistoryFeeUnavailableError());
  try {
    expect((await run()).failed).toBe(true);
    expect(await hasFailedGuardianHistory(account)).toBe(true);
    expect((await operatorCheckpoint('https://one'))?.version).toBe(GUARDIAN_HISTORY_VERSION);
    createClient.mockClear();
    expect((await run()).failed).toBe(true);
    expect(createClient).not.toHaveBeenCalled();
  } finally {
    // An unconsumed one-shot would answer the next test's decode.
    decode.mockReset();
  }
});

it('reads a completed checkpoint of another history version again', async () => {
  await saveOlderVersionCheckpoint('https://two', { completed: true });
  expect((await run()).restored).toBe(3);
  expect(createClient.mock.calls.map(call => call[1])).toContain('https://two');
  expect(await transactions.count()).toBe(3);
});

it('fills missing Guardian-switch endpoints from a richer copy on another source', async () => {
  const first = source('https://one', [{ entries: [entry(2)] }]);
  const second = source('https://two', [{ entries: [entry(2)] }]);
  jest.spyOn(first, 'getDelta').mockResolvedValue({
    ...delta(2),
    metadata: { proposal: { proposalType: 'switch_guardian' } }
  });
  jest.spyOn(second, 'getDelta').mockResolvedValue({
    ...delta(2),
    metadata: {
      proposal: { proposalType: 'switch_guardian', newGuardianEndpoint: 'https://new' }
    }
  });
  await run();
  const rows = await transactions.toArray();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.extraInputs).toEqual({
    previousGuardianEndpoint: 'https://two',
    newGuardianEndpoint: 'https://new'
  });
  expect(rows[0]?.recovery?.operators).toEqual(['https://one', 'https://two']);
  // An endpoint a Guardian reported is data, not an operator to contact.
  createClient.mockClear();
  await run();
  expect(createClient.mock.calls.map(call => call[1])).not.toContain('https://new');
});

it('ignores a saved checkpoint for an operator outside the list without deleting it', async () => {
  const id = historyCheckpointId('testnet', 'account', 'https://attacker');
  const { generation } = await readGuardianHistoryState();
  await saveGuardianHistoryCheckpoint(generation, {
    id,
    network: 'testnet',
    accountId: 'account',
    operator: 'https://attacker',
    version: GUARDIAN_HISTORY_VERSION,
    seenCursors: [],
    completed: false,
    restored: 0
  });
  expect((await run()).sourceFailures).toBe(0);
  expect(createClient.mock.calls.map(call => call[1])).toEqual(['https://one', 'https://two']);
  expect((await readGuardianHistoryState()).checkpoints[id]?.operator).toBe('https://attacker');
});

const localSwitch = (previousGuardianEndpoint: string, restoredFromBackup?: boolean) =>
  transactions.add({
    id: 'local-switch',
    type: 'switch-guardian',
    accountId: 'account',
    status: ITransactionStatus.Completed,
    initiatedAt: 1,
    displayIcon: 'DEFAULT',
    restoredFromBackup,
    extraInputs: { previousGuardianEndpoint, newGuardianEndpoint: 'https://one' }
  });

it('visits the previous operator of a switch the wallet made itself', async () => {
  source('http://localhost:3001', []);
  await localSwitch('http://localhost:3001');
  await run();
  expect(createClient.mock.calls.map(call => call[1])).toContain('http://localhost:3001');
});

const switchRow = (
  status: ITransactionStatus,
  previousGuardianEndpoint: string,
  newGuardianEndpoint: string,
  extra: Record<string, unknown> = {}
) =>
  transactions.add({
    id: 'switch-row',
    type: 'switch-guardian',
    accountId: 'account',
    status,
    initiatedAt: 1,
    displayIcon: 'DEFAULT',
    extraInputs: { previousGuardianEndpoint, newGuardianEndpoint, ...extra }
  });
const failedSwitch = (previousGuardianEndpoint: string, newGuardianEndpoint: string) =>
  switchRow(ITransactionStatus.Failed, previousGuardianEndpoint, newGuardianEndpoint);
// Its first history read answers that it serves no history: unsupported, a failure for an own operator.
const servesNoHistory = (endpoint: string) => {
  const client = source(endpoint, []);
  jest
    .spyOn(client, 'getDeltaHistory')
    .mockReset()
    .mockRejectedValue(new GuardianHttpError(404, 'Not Found', 'no history'));
};

it('does not visit the target of a switch that never committed', async () => {
  const target = source('http://localhost:3002', []);
  jest.spyOn(target, 'getDeltaHistory').mockReset().mockRejectedValue(new Error('offline'));
  await failedSwitch('https://one', 'http://localhost:3002');
  const result = await run();
  expect(createClient.mock.calls.map(call => call[1])).not.toContain('http://localhost:3002');
  expect(result.sourceFailures).toBe(0);
});

it('visits the previous operator of a switch whose row ended Failed', async () => {
  source('http://localhost:3001', []);
  source('http://localhost:3002', []);
  await failedSwitch('http://localhost:3001', 'http://localhost:3002');
  await run();
  const visited = createClient.mock.calls.map(call => call[1]);
  expect(visited).toContain('http://localhost:3001');
  expect(visited).not.toContain('http://localhost:3002');
});

it('visits the target of a completed switch as an operator the account used', async () => {
  servesNoHistory('http://localhost:3002');
  await switchRow(ITransactionStatus.Completed, 'https://one', 'http://localhost:3002', {
    endpointPersistFailed: true
  });
  const result = await run();
  expect(createClient.mock.calls.map(call => call[1])).toContain('http://localhost:3002');
  expect(result.sourceFailures).toBe(1);
  expect(result.deferredSources).toBe(0);
});

// Production defers the whole pass while a switch is in flight; with shouldYield at null this pins line 183's arm.
it.each([
  ['queued', ITransactionStatus.Queued],
  ['generating', ITransactionStatus.GeneratingTransaction]
])('visits the origin but not the target of a switch still %s', async (_name, status) => {
  servesNoHistory('http://localhost:3001');
  source('http://localhost:3002', []);
  await switchRow(status, 'http://localhost:3001', 'http://localhost:3002');
  const result = await run();
  const visited = createClient.mock.calls.map(call => call[1]);
  expect(visited).toContain('http://localhost:3001');
  expect(visited).not.toContain('http://localhost:3002');
  expect(result.sourceFailures).toBe(1);
  expect(result.deferredSources).toBe(0);
});

it('does not visit an operator named by a row restored from a backup file', async () => {
  source('http://localhost:3001', []);
  await localSwitch('http://localhost:3001', true);
  await run();
  expect(createClient.mock.calls.map(call => call[1])).not.toContain('http://localhost:3001');
});

it('does not visit a plain http operator on a remote host', async () => {
  source('http://plain.example', []);
  await localSwitch('http://plain.example');
  await run();
  expect(createClient.mock.calls.map(call => call[1])).not.toContain('http://plain.example');
});

it('reads a renamed built-in host once under the spelling the account saved', async () => {
  const oldHost = 'https://guardian.openzeppelin.com';
  const builtIn = mockNetworkGuardianEndpoints.get('testnet');
  mockNetworkGuardianEndpoints.set('testnet', ['https://guardian-testnet.openzeppelin.com']);
  jest.mocked(resolveGuardianEndpoint).mockReturnValue(oldHost);
  try {
    source(oldHost, [{ entries: [entry(1)] }]);
    expect((await run()).sourceFailures).toBe(0);
    expect(createClient.mock.calls.map(call => call[1])).toEqual([oldHost]);
    expect(Object.values((await readGuardianHistoryState()).checkpoints)).toHaveLength(1);
  } finally {
    mockNetworkGuardianEndpoints.set('testnet', builtIn ?? []);
    jest.mocked(resolveGuardianEndpoint).mockReturnValue('https://one');
  }
});

it('finds a checkpoint written under the old host name when the list spells the new one', async () => {
  const oldHost = 'https://guardian.openzeppelin.com';
  const newHost = 'https://guardian-testnet.openzeppelin.com';
  const builtIn = mockNetworkGuardianEndpoints.get('testnet');
  mockNetworkGuardianEndpoints.set('testnet', [newHost]);
  try {
    await saveCheckpoint('https://one', { completed: true });
    await saveCheckpoint(oldHost, { completed: true });
    source(oldHost, []);
    source(newHost, []);
    expect((await run()).sourceFailures).toBe(0);
    expect(createClient).not.toHaveBeenCalled();
  } finally {
    mockNetworkGuardianEndpoints.set('testnet', builtIn ?? []);
  }
});

describe('own operator across a renamed host', () => {
  const oldHost = 'https://guardian.openzeppelin.com';
  const newHost = 'https://guardian-testnet.openzeppelin.com';
  const builtIn = mockNetworkGuardianEndpoints.get('testnet');
  const hostCheckpoint = async () => operatorCheckpoint(newHost);

  // The list keeps the built-in new spelling while the wallet's own switch row recorded the old one.
  beforeEach(async () => {
    mockNetworkGuardianEndpoints.set('testnet', [newHost]);
    await switchRow(ITransactionStatus.Completed, oldHost, 'https://one');
  });
  afterEach(() => {
    mockNetworkGuardianEndpoints.set('testnet', builtIn ?? []);
  });

  it('counts an unsupported answer as an own failure and leaves its checkpoint open', async () => {
    servesNoHistory(newHost);
    const result = await run();
    expect(result.sourceFailures).toBeGreaterThanOrEqual(1);
    expect(result.deferredSources).toBe(0);
    expect((await hostCheckpoint())?.completed).toBe(false);
  });

  it('fails the pass on a network error instead of deferring it', async () => {
    const client = source(newHost, []);
    jest.spyOn(client, 'getDeltaHistory').mockReset().mockRejectedValue(new Error('offline'));
    const result = await run();
    expect(result.sourceFailures).toBeGreaterThanOrEqual(1);
    expect(result.deferredSources).toBe(0);
  });

  it('keeps counting an unsupported answer remembered by the session as an own failure', async () => {
    servesNoHistory(newHost);
    await run();
    createClient.mockClear();
    const result = await run();
    expect(createClient.mock.calls.map(call => call[1])).not.toContain(newHost);
    expect(result.sourceFailures).toBeGreaterThanOrEqual(1);
    expect(result.deferredSources).toBe(0);
  });
});

describe('endpoint override reloads', () => {
  it('forwards publicScope on live history progress checkpoints', async () => {
    const scope = 'cd'.repeat(32);
    await recoverGuardianHistory(account, {
      createClient,
      shouldYield,
      generation: await storedGeneration(),
      publicScope: scope
    });

    expect(reportGuardianNoteRecoveryProgress).toHaveBeenCalledWith(
      expect.objectContaining({ step: 'history', publicScope: scope })
    );
  });

  it('returns deferred without calling createClient when context.endpointEpoch is already stale', async () => {
    const staleEpoch = currentGuardianWriteGeneration();
    retireGuardianWritesForEndpointChange();

    const result = await recoverGuardianHistory(account, {
      createClient,
      shouldYield,
      generation: await storedGeneration(),
      endpointEpoch: staleEpoch
    });

    expect(result).toEqual({ deferred: true, sourceFailures: 0, restored: 0, deferredSources: 0 });
    expect(createClient).not.toHaveBeenCalled();
  });

  it('clears remembered unsupported exclusions after an endpoint epoch bump without a lock', async () => {
    const client = source('https://one', []);
    jest.spyOn(client, 'getDeltaHistory').mockRejectedValue(new GuardianHttpError(404, 'Not Found', 'missing'));
    await run();

    createClient.mockClear();
    await run();
    expect(createClient.mock.calls.map(call => call[1])).not.toContain('https://one');

    retireGuardianWritesForEndpointChange();
    createClient.mockClear();
    await run();
    expect(createClient.mock.calls.map(call => call[1])).toContain('https://one');
  });

  it('defers and skips saving checkpoint when epoch bumps during getDeltaHistory', async () => {
    const client = source('https://one', []);
    jest.spyOn(client, 'getDeltaHistory').mockImplementationOnce(async () => {
      retireGuardianWritesForEndpointChange();
      throw new GuardianHttpError(404, 'Not Found', 'missing');
    });
    const saveSpy = jest.mocked(saveGuardianHistoryCheckpoint);
    saveSpy.mockClear();

    const result = await run();
    expect(result).toEqual({ deferred: true, sourceFailures: 0, restored: 0, deferredSources: 0 });
    expect(saveSpy).not.toHaveBeenCalled();
    expect(await operatorCheckpoint('https://one')).toBeUndefined();
  });

  it('defers without persisting checkpoint when epoch bumps while saveGuardianHistoryCheckpoint is in flight', async () => {
    const client = source('https://one', []);
    const generation = await storedGeneration();
    await actualSave(generation, {
      id: historyCheckpointId('testnet', 'account', 'https://one'),
      network: 'testnet',
      accountId: 'account',
      operator: 'https://one',
      version: GUARDIAN_HISTORY_VERSION,
      seenCursors: [],
      completed: false,
      restored: 0,
      failure: 'unsupported',
      unsupportedPasses: 2
    });
    jest.spyOn(client, 'getDeltaHistory').mockRejectedValueOnce(new GuardianHttpError(404, 'Not Found', 'missing'));
    jest.mocked(saveGuardianHistoryCheckpoint).mockImplementationOnce(async (gen, checkpoint, shouldPersist) => {
      retireGuardianWritesForEndpointChange();
      return actualSave(gen, checkpoint, shouldPersist);
    });

    const result = await run();
    expect(result).toEqual({ deferred: true, sourceFailures: 0, restored: 0, deferredSources: 0 });
    expect(await operatorCheckpoint('https://one')).toMatchObject({
      unsupportedPasses: 2,
      completed: false
    });
  });

  it('defers without persisting checkpoint when endpoint state changes on the same network without an epoch bump', async () => {
    const client = source('https://one', []);
    jest.spyOn(client, 'getDeltaHistory').mockImplementationOnce(async () => {
      mockEndpointState = { override: { rpcUrl: 'https://other.example/rpc' }, feeFaucetId: undefined };
      return { entries: [entry(2)] };
    });

    const result = await run();
    expect(result.deferred).toBe(true);
    expect(result.sourceFailures).toBe(0);
    expect(await transactions.count()).toBe(0);
    expect(await operatorCheckpoint('https://one')).toBeUndefined();
  });

  it('defers cleanly when epoch bumps during the initial progress write', async () => {
    jest.mocked(reportGuardianNoteRecoveryProgress).mockImplementationOnce(async () => {
      retireGuardianWritesForEndpointChange();
    });

    const result = await run();
    expect(result).toEqual({ deferred: true, sourceFailures: 0, restored: 0, deferredSources: 0 });
    expect(createClient).not.toHaveBeenCalled();
  });

  it('defers without saving checkpoint when epoch bumps during getDelta', async () => {
    const client = source('https://one', [{ entries: [entry(2)] }]);
    jest.spyOn(client, 'getDelta').mockImplementationOnce(async () => {
      retireGuardianWritesForEndpointChange();
      return {
        accountId: 'account',
        nonce: 2,
        prevCommitment: '',
        newCommitment: 'commitment-2',
        deltaPayload: { signatures: [] } as unknown as DeltaObject['deltaPayload'],
        status: { status: 'canonical', timestamp },
        metadata: { proposal: { proposalType: 'swap' } }
      };
    });

    const result = await run();
    expect(result).toEqual({ deferred: true, sourceFailures: 0, restored: 0, deferredSources: 0 });
    expect(await operatorCheckpoint('https://one')).toBeUndefined();
  });
});

describe('throughput batching and concurrency (#2752)', () => {
  it('bounds concurrent getDelta lookahead to 6 while decoding newest-first', async () => {
    fakeTimers();
    const entries = Array.from({ length: 15 }, (_, i) => entry(15 - i));
    const client = source('https://one', [{ entries }]);
    source('https://two', []);
    let inFlight = 0;
    let peak = 0;
    const decoded: string[] = [];
    const resolvers = new Map<number, () => void>();
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        await new Promise<void>(resolve => {
          resolvers.set(nonce, resolve);
        });
        return delta(nonce);
      } finally {
        inFlight--;
      }
    });
    jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => {
      decoded.push(encoded);
      return {
        summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
        p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
      };
    });
    const pass = startRun();
    try {
      await until(() => resolvers.size === 6);
      expect(peak).toBe(6);
      expect([...resolvers.keys()]).toEqual([15, 14, 13, 12, 11, 10]);
      // Completing nonces 14..10 while head nonce 15 is stalled must NOT prefetch nonce 9 (backpressure cap = 6).
      for (const n of [14, 13, 12, 11, 10]) {
        resolvers.get(n)!();
        resolvers.delete(n);
      }
      for (let i = 0; i < 5; i++) await jest.advanceTimersByTimeAsync(0);
      expect(resolvers.has(9)).toBe(false);
      expect(decoded).toEqual([]);
      // Once head nonce 15 completes, lookahead advances.
      resolvers.get(15)!();
      resolvers.delete(15);
      await until(() => resolvers.has(9));
      while (decoded.length < 15 || !pass.state.resolved) {
        for (const [nonce, resolve] of [...resolvers.entries()]) {
          resolvers.delete(nonce);
          resolve();
        }
        await jest.advanceTimersByTimeAsync(0);
        if (pass.state.resolved) break;
      }
      expect(decoded).toEqual(entries.map(item => String(item.nonce)));
      expect(peak).toBeLessThanOrEqual(6);
      expect(pass.state.result?.sourceFailures).toBe(0);
    } finally {
      for (const resolve of resolvers.values()) resolve();
      await until(() => pass.state.resolved);
      jest.useRealTimers();
    }
  });

  it('preserves sibling failure instead of masking it as HistoryInterrupted when an earlier entry retries', async () => {
    const client = source('https://two', [{ entries: [entry(12), entry(11)] }]);
    let attempts12 = 0;
    let release12!: () => void;
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
      if (nonce === 12) {
        if (attempts12++ === 0) {
          await new Promise<void>(resolve => {
            release12 = resolve;
          });
          throw new GuardianHttpError(503, 'Unavailable', 'network');
        }
        return delta(12);
      }
      // Nonce 11 fails with 404 before nonce 12 retries.
      release12();
      throw new GuardianHttpError(404, 'Not Found', '');
    });
    const result = await run();
    expect(result.deferred).toBe(false);
    expect(result.deferredSources).toBe(1);
    expect(await twoCheckpoint()).toMatchObject({ failure: 'unsupported', deferredFailurePasses: 1 });
  });

  it('reconciles flushed batches even when a later entry on the page fails', async () => {
    const entries = Array.from({ length: 25 }, (_, i) => entry(25 - i));
    source('https://one', [{ entries }]);
    source('https://two', []);
    const orderNote: GuardianHistoryNote = {
      id: 'order-24',
      visibility: 'public',
      sender: 'account',
      assets: [{ faucetId: 'miden', amount: '70' }],
      swap: { orderId: '88', requestedAsset: { faucetId: 'ieth', amount: '30' } }
    };
    const paybackNote: GuardianHistoryNote = {
      id: 'payback-25',
      visibility: 'public',
      recipient: 'account',
      assets: [{ faucetId: 'ieth', amount: '30' }],
      swap: { orderId: '88' }
    };
    jest.spyOn(clients.get('https://one')!, 'getDelta').mockImplementation(async (_account, nonce) => ({
      ...delta(nonce),
      metadata: { proposal: { proposalType: nonce === 25 ? 'consume_notes' : 'swap' } }
    }));
    jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => {
      if (encoded === '4') throw new GuardianHistoryDataError('corrupt entry 4');
      return {
        summary: {
          accountId: 'account',
          inputNotes: encoded === '25' ? [paybackNote] : [],
          outputNotes: encoded === '24' ? [orderNote] : []
        },
        p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
      };
    });
    const result = await run();
    expect(result.sourceFailures).toBe(1);
    const rows = await transactions.toArray();
    const order = rows.find(row => row.recovery?.nonce === 24);
    const payback = rows.find(row => row.recovery?.nonce === 25);
    expect(payback?.extraInputs.swapOrderTxId).toBe(order?.id);
  });

  it('stops prefetching remaining entries after a sibling rejection and cancels abandoned retries', async () => {
    const entries = Array.from({ length: 12 }, (_, i) => entry(12 - i));
    const client = source('https://one', [{ entries }]);
    source('https://two', []);
    const calls = new Map<number, number>();
    let releaseHead!: () => void;
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
      calls.set(nonce, (calls.get(nonce) ?? 0) + 1);
      if (nonce === 12) {
        await new Promise<void>(resolve => {
          releaseHead = resolve;
        });
        return delta(12);
      }
      if (nonce === 11) {
        const err = new GuardianHttpError(404, 'Not Found', '');
        setTimeout(() => releaseHead(), 10);
        throw err;
      }
      if (nonce === 10) {
        await new Promise<void>(resolve => setTimeout(resolve, 5));
        throw new GuardianHttpError(503, 'Unavailable', 'network');
      }
      return delta(nonce);
    });
    const result = await run();
    expect(result.sourceFailures).toBe(1);
    expect([...calls.keys()].every(nonce => nonce >= 7)).toBe(true);
    expect(calls.get(10)).toBe(1);
  });

  it('cancels prefetched getDelta work cleanly without unhandled rejections on yield', async () => {
    const entries = Array.from({ length: 10 }, (_, i) => entry(10 - i));
    const client = source('https://one', [{ entries }]);
    source('https://two', []);
    const requested: number[] = [];
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
      requested.push(nonce);
      if (nonce === 10) {
        shouldYield.mockResolvedValue('wallet locked');
      }
      throw new GuardianHttpError(503, 'Unavailable', 'network');
    });
    const result = await run();
    expect(result.deferred).toBe(true);
    expect(await operatorCheckpoint('https://one')).toBeUndefined();
    expect(requested.every(nonce => nonce >= 5)).toBe(true);
  });

  it('attributes failed getDelta session accurately when an earlier entry retries into a later session', async () => {
    const client = source('https://two', [{ entries: [entry(3), entry(2)] }]);
    let attempts3 = 0;
    let releaseThree!: () => void;
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
      if (nonce === 3) {
        if (attempts3++ === 0) {
          await new Promise<void>(resolve => {
            releaseThree = resolve;
          });
          throw new GuardianHttpError(503, 'Unavailable', 'network');
        }
        return delta(3);
      }
      // Nonce 2 fails in session 0 before forgetUnsupportedHistorySources bumps to session 1.
      forgetUnsupportedHistorySources();
      releaseThree();
      throw new GuardianHttpError(404, 'Not Found', '');
    });
    const result = await run();
    expect(result.deferredSources).toBe(1);
    // Because nonce 2 failed in session 0 (not session 1), it must not be cached in session 1's skip set.
    createClient.mockClear();
    source('https://two', [{ entries: [entry(3), entry(2)] }]);
    const second = await run();
    expect(second.deferredSources).toBe(0);
    expect(createClient.mock.calls.map(call => call[1])).toContain('https://two');
  });

  it('deduplicates page P2IDE candidates with full notes overriding partial ids', async () => {
    source('https://one', [{ entries: [entry(3), entry(2)] }]);
    source('https://two', []);
    jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => ({
      summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
      p2ideCandidates:
        encoded === '3'
          ? { fullNotes: [], partialPublicNoteIds: ['shared-note', 'partial-only'] }
          : {
              fullNotes: [{ id: 'shared-note', bytes: new Uint8Array([1, 2]) }],
              partialPublicNoteIds: ['partial-only']
            }
    }));
    await run();
    expect(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).toHaveBeenCalledTimes(1);
    expect(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).toHaveBeenCalledWith(
      {
        fullNotes: [{ id: 'shared-note', bytes: new Uint8Array([1, 2]) }],
        partialPublicNoteIds: ['partial-only']
      },
      account.publicKey,
      expect.objectContaining({ generation: await storedGeneration() }),
      expect.any(Function)
    );
  });

  it('defers cleanly when a cross-realm RecoveryContextReplacedError is raised during decode or P2IDE import', async () => {
    const replaced = { name: 'RecoveryContextReplacedError', message: 'recovery context replaced' };
    jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockRejectedValueOnce(replaced);
    const first = await run();
    expect(first).toMatchObject({ deferred: true, sourceFailures: 0 });
    expect(await operatorCheckpoint('https://one')).toBeUndefined();

    source('https://one', [{ entries: [entry(2)] }]);
    source('https://two', []);
    jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mockRejectedValueOnce(replaced);
    const second = await run();
    expect(second).toMatchObject({ deferred: true, sourceFailures: 0 });
    expect(await operatorCheckpoint('https://one')).toBeUndefined();
  });

  it('flushes the first record immediately and batches subsequent records in exact bounded transactions', async () => {
    const entries = Array.from({ length: 50 }, (_, i) => entry(50 - i));
    source('https://one', [{ entries }]);
    source('https://two', []);
    let countBeforeSecondDecode = -1;
    jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => {
      if (encoded === '49') countBeforeSecondDecode = await transactions.count();
      return {
        summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
        p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
      };
    });
    const dbRef = (await import('../repo')).db;
    const txSpy = jest.spyOn(dbRef, 'transaction');
    const whereSpy = jest.spyOn(transactions, 'where');
    try {
      const result = await run();
      expect(result).toEqual({ deferred: false, sourceFailures: 0, restored: 50, deferredSources: 0 });
      expect(countBeforeSecondDecode).toBe(1);
      expect(await transactions.count()).toBe(50);
      // 1 immediate head commit + ceil(49 / 20) = 3 batch commits (reconcile folded into the last).
      expect(txSpy.mock.calls.length).toBe(4);
      // 1 initial local scan + 1 snapshot load + 1 end-of-page reconcile scan (not repeated on intermediate batches).
      expect(whereSpy.mock.calls.length).toBe(3);
    } finally {
      whereSpy.mockRestore();
      txSpy.mockRestore();
    }
  });

  it('preserves concurrent row updates landing between batched Dexie writes', async () => {
    const entries = Array.from({ length: 25 }, (_, i) => entry(25 - i));
    source('https://one', [{ entries }]);
    source('https://two', []);
    await transactions.put({
      id: 'existing-row',
      type: 'swap',
      accountId: account.publicKey,
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: 'SWAP',
      recovered: true,
      restoredFromBackup: true,
      extraInputs: { autoConsume: false },
      recovery: {
        version: GUARDIAN_HISTORY_VERSION - 1,
        network: 'testnet',
        operators: ['https://old'],
        nonce: 2,
        finalCommitment: 'commitment-2',
        inputNotes: [],
        outputNotes: [],
        completeness: 'decoded',
        reclaimed: false
      }
    });
    const tip = { noteId: 'rem-2', depth: 1, remainingOffered: 9n };
    jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => {
      if (encoded === '2') await transactions.update('existing-row', { 'extraInputs.recoveredTip': tip });
      return {
        summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
        p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
      };
    });
    const result = await run();
    expect(result.sourceFailures).toBe(0);
    expect((await transactions.get('existing-row'))?.extraInputs.recoveredTip).toEqual(tip);
    expect((await transactions.get('existing-row'))?.recovery?.version).toBe(GUARDIAN_HISTORY_VERSION);
  });

  it('retries authentication_replay and collapses delta concurrency to 1 for the operator', async () => {
    const entries = Array.from({ length: 12 }, (_, i) => entry(12 - i));
    const client = source('https://one', [{ entries }]);
    source('https://two', []);
    let inFlight = 0;
    let replayed = false;
    let initialWaveEnded = false;
    let peakAfterDrain = 0;
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
      inFlight++;
      if (replayed && initialWaveEnded) peakAfterDrain = Math.max(peakAfterDrain, inFlight);
      try {
        if (!replayed && inFlight > 1) {
          replayed = true;
          throw new GuardianHttpError(401, 'Unauthorized', 'authentication_replay');
        }
        await new Promise(resolve => setTimeout(resolve, 10));
        return delta(nonce);
      } finally {
        inFlight--;
        if (replayed && inFlight === 0) initialWaveEnded = true;
      }
    });
    const result = await run();
    expect(result).toEqual({ deferred: false, sourceFailures: 0, restored: 12, deferredSources: 0 });
    expect(replayed).toBe(true);
    expect(peakAfterDrain).toBe(1);
  });

  it('keeps HistoryInterrupted when a sibling rejects with 503 after an earlier sibling saw a wallet lock', async () => {
    const client = source('https://two', [{ entries: [entry(12), entry(11), entry(10)] }]);
    let locked = false;
    let release12!: () => void;
    let release10!: () => void;
    const cheap = jest.fn(async () => (locked ? 'wallet locked' : null));
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
      if (nonce === 12) {
        await new Promise<void>(resolve => {
          release12 = resolve;
        });
        throw new GuardianHttpError(503, 'Unavailable', 'network');
      }
      if (nonce === 11) {
        locked = true;
        throw new GuardianHttpError(503, 'Unavailable', 'network');
      }
      await new Promise<void>(resolve => {
        release10 = resolve;
      });
      throw new GuardianHttpError(404, 'Not Found', '');
    });
    const pending = recoverGuardianHistory(account, {
      createClient,
      shouldYield,
      shouldYieldCheap: cheap,
      generation: await storedGeneration()
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    release10();
    await new Promise(resolve => setTimeout(resolve, 20));
    // Unlock before head unwinds and saveOrInterrupt runs.
    locked = false;
    release12();
    const result = await pending;
    expect(result.deferred).toBe(true);
    expect(await twoCheckpoint()).toBeUndefined();
  });

  it('flushes buffered P2IDE candidates even when a later entry on the page fails', async () => {
    const entries = Array.from({ length: 25 }, (_, i) => entry(25 - i));
    source('https://one', [{ entries }]);
    source('https://two', []);
    jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => {
      if (encoded === '1') throw new GuardianHistoryDataError('corrupt tail');
      return {
        summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
        p2ideCandidates:
          encoded === '25'
            ? { fullNotes: [{ id: 'full-25', bytes: new Uint8Array([1]) }], partialPublicNoteIds: [] }
            : { fullNotes: [], partialPublicNoteIds: [] }
      };
    });
    const result = await run();
    expect(result.sourceFailures).toBe(1);
    expect(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).toHaveBeenCalledWith(
      { fullNotes: [{ id: 'full-25', bytes: new Uint8Array([1]) }], partialPublicNoteIds: [] },
      account.publicKey,
      expect.objectContaining({ generation: await storedGeneration() }),
      expect.any(Function)
    );
    expect((await operatorCheckpoint('https://one'))?.completed).not.toBe(true);
  });

  it('flushes P2IDE candidates mid-page in bounded batches above HISTORY_P2IDE_BATCH_SIZE', async () => {
    const entries = Array.from({ length: 50 }, (_, i) => entry(50 - i));
    source('https://one', [{ entries }]);
    source('https://two', []);
    jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => ({
      summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
      p2ideCandidates: {
        fullNotes: [{ id: `full-${encoded}-a`, bytes: new Uint8Array([1]) }],
        partialPublicNoteIds: [`partial-${encoded}-b`]
      }
    }));
    const result = await run();
    expect(result.sourceFailures).toBe(0);
    const calls = jest.mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates).mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [candidates] of calls) {
      expect(candidates.fullNotes.length + candidates.partialPublicNoteIds.length).toBeLessThanOrEqual(50);
    }
    const importedIds = new Set(
      calls.flatMap(([candidates]) => [
        ...candidates.fullNotes.map(note => note.id),
        ...candidates.partialPublicNoteIds
      ])
    );
    expect(importedIds.size).toBe(100);
  });

  it('keeps delta concurrency collapsed to 1 across subsequent pages of the same operator', async () => {
    const page1 = Array.from({ length: 6 }, (_, i) => entry(12 - i));
    const page2 = Array.from({ length: 6 }, (_, i) => entry(6 - i));
    const client = source('https://one', [{ entries: page1, nextCursor: 'p2' }, { entries: page2 }]);
    source('https://two', []);
    let inFlight = 0;
    let replayed = false;
    let peakPage2 = 0;
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
      inFlight++;
      if (nonce <= 6) peakPage2 = Math.max(peakPage2, inFlight);
      try {
        if (!replayed && inFlight > 1) {
          replayed = true;
          throw new GuardianHttpError(401, 'Unauthorized', 'authentication_replay');
        }
        await new Promise(resolve => setTimeout(resolve, 10));
        return delta(nonce);
      } finally {
        inFlight--;
      }
    });
    const result = await run();
    expect(result).toEqual({ deferred: false, sourceFailures: 0, restored: 12, deferredSources: 0 });
    expect(replayed).toBe(true);
    expect(peakPage2).toBe(1);
  });

  it('propagates WasmClientPoisonedError thrown by the error-path P2IDE cleanup flush', async () => {
    source('https://one', [{ entries: [entry(2), entry(1)] }]);
    source('https://two', []);
    jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => {
      if (encoded === '1') throw new GuardianHistoryDataError('corrupt tail');
      return {
        summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
        p2ideCandidates: { fullNotes: [{ id: 'full-2', bytes: new Uint8Array([1]) }], partialPublicNoteIds: [] }
      };
    });
    jest
      .mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates)
      .mockRejectedValueOnce(new WasmClientPoisonedError('realm-error'));
    const result = await run();
    expect(result).toMatchObject({ deferred: true, evicted: true, restored: 1 });
  });

  it('prefers sibling HistoryInterrupted over a direct non-cancelled head rejection', async () => {
    const client = source('https://two', [{ entries: [entry(12), entry(11)] }]);
    let locked = false;
    let release12!: () => void;
    const cheap = jest.fn(async () => (locked ? 'wallet locked' : null));
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
      if (nonce === 12) {
        await new Promise<void>(resolve => {
          release12 = resolve;
        });
        throw new GuardianHttpError(404, 'Not Found', '');
      }
      locked = true;
      throw new GuardianHttpError(503, 'Unavailable', 'network');
    });
    const pending = recoverGuardianHistory(account, {
      createClient,
      shouldYield,
      shouldYieldCheap: cheap,
      generation: await storedGeneration()
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    locked = false;
    release12();
    const result = await pending;
    expect(result.deferred).toBe(true);
    expect(await twoCheckpoint()).toBeUndefined();
  });

  it('defers with HistoryInterrupted when a sibling locks while the head entry fails decode', async () => {
    const client = source('https://two', [{ entries: [entry(12), entry(11)] }]);
    let locked = false;
    const cheap = jest.fn(async () => (locked ? 'wallet locked' : null));
    jest.spyOn(client, 'getDelta').mockImplementation(async (_account, nonce) => {
      if (nonce === 11) {
        locked = true;
        throw new GuardianHttpError(503, 'Unavailable', 'network');
      }
      await new Promise(resolve => setTimeout(resolve, 20));
      return delta(nonce);
    });
    jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementationOnce(async () => {
      // Unlock before outer catch saves any failure checkpoint.
      locked = false;
      throw new GuardianHistoryDataError('bad summary');
    });
    const result = await recoverGuardianHistory(account, {
      createClient,
      shouldYield,
      shouldYieldCheap: cheap,
      generation: await storedGeneration()
    });
    expect(result.deferred).toBe(true);
    expect(await twoCheckpoint()).toBeUndefined();
  });

  it('discards unflushed tail P2IDE candidates when a later entry on the page fails', async () => {
    const entries = Array.from({ length: 25 }, (_, i) => entry(25 - i));
    source('https://one', [{ entries }]);
    source('https://two', []);
    jest.mocked(midenClientProxy.decodeGuardianHistoryWithP2ideCandidates).mockImplementation(async encoded => {
      if (encoded === '2') throw new GuardianHistoryDataError('corrupt tail');
      if (encoded === '3') {
        return {
          summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
          p2ideCandidates: { fullNotes: [{ id: 'unflushed-3', bytes: new Uint8Array([3]) }], partialPublicNoteIds: [] }
        };
      }
      if (encoded === '25') {
        return {
          summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
          p2ideCandidates: { fullNotes: [{ id: 'flushed-25', bytes: new Uint8Array([1]) }], partialPublicNoteIds: [] }
        };
      }
      return {
        summary: { accountId: 'account', inputNotes: [], outputNotes: [] },
        p2ideCandidates: { fullNotes: [], partialPublicNoteIds: [] }
      };
    });
    const result = await run();
    expect(result.sourceFailures).toBe(1);
    const importedIds = jest
      .mocked(midenClientProxy.importGuardianHistoryP2ideNoteCandidates)
      .mock.calls.flatMap(([candidates]) => candidates.fullNotes.map(note => note.id));
    expect(importedIds).toEqual(['flushed-25']);
  });
});
