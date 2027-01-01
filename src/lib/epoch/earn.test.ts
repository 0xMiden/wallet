import { keccak256, toBytes } from 'viem';

import { updateEarnDepositStatus } from 'lib/miden/activity';
import * as Repo from 'lib/miden/repo';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { getEarnMarket } from 'lib/remote-config/values';

import { getCurrentMidenBlock } from './chain';
import { EpochCollateralNoteMismatchError } from './collateral-guard';
import {
  buildEarnIntent,
  type EarnDepositReview,
  EarnDepositReviewChangedError,
  getEarnQuote,
  type OpenEarnPositionArgs,
  openEarnPosition,
  quoteEarnDeposit,
  pollEarnIntentStatus,
  reconcileEarnDeposits,
  resolveEarnIntentOutcome
} from './earn';
import { createEarnP2IDENote } from './earn-note';
import { EPOCH_INTENT_STATUS_TIMEOUT_MS } from './intent-status';
import { clearPollRegistryForTests, createIntentPollCoordinator } from './poll-registry';
import { earnMarketForVault } from './pools-read';
import { getEpochReadOnlySdk } from './sdk';
import {
  TEST_ALLOCATOR_ACCOUNT,
  TEST_ALLOCATOR_URL,
  TEST_BRIDGE_CONFIG_SNAPSHOT,
  TEST_EARN_MARKET,
  TEST_EVM_CHAIN_ID,
  TEST_MIDEN_USDC
} from './testing/bridge-config';
import { deferred, SharedEarnLocks } from './testing/earn-locks';
import { AAVE_V3_LISTING } from './testing/pools-fixtures';

const mockGetBridgeConfigSnapshot = jest.fn<BridgeConfigSnapshot, []>();

jest.mock('@epoch-protocol/epoch-intents-sdk', () => ({
  CollateralType: { Miden: 'Miden' },
  EpochIntentSDK: class {},
  TaskType: { ProtocolInteraction: 'ProtocolInteraction' }
}));
jest.mock('./bridge', () => ({ normalizeMidenIdToHex: (v: string) => v }));
jest.mock('./chain', () => ({
  getCurrentMidenBlock: jest.fn(),
  MIDEN_MIN_RECLAIM_BLOCKS: 100,
  MIDEN_RECLAIM_BUFFER_BLOCKS: 10
}));
jest.mock('./earn-note', () => ({ createEarnP2IDENote: jest.fn() }));
jest.mock('./sdk', () => ({ getEpochReadOnlySdk: jest.fn() }));
jest.mock('lib/miden/activity', () => ({ updateEarnDepositStatus: jest.fn() }));
jest.mock('lib/miden/repo', () => ({ transactions: { filter: jest.fn(), where: jest.fn() } }));
jest.mock('lib/remote-config/runtime', () => ({ getBridgeConfigSnapshot: () => mockGetBridgeConfigSnapshot() }));
jest.mock('lib/remote-config/values', () =>
  jest
    .requireActual<typeof import('./testing/bridge-config')>('./testing/bridge-config')
    .remoteConfigValuesMock(() => mockGetBridgeConfigSnapshot())
);

const SEPOLIA = TEST_EVM_CHAIN_ID;
const MIDEN_CHAIN = 999;
const SPONSOR = '0x1111111111111111111111111111111111111111';

function bridgeSnapshot(allocatorUrl: string | undefined, accountId: string | undefined): BridgeConfigSnapshot {
  const snapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
  const config = snapshot.config;
  const derived = snapshot.derived;
  if (!config || !derived || !config['bridge-providers'].epoch) throw new Error('incomplete bridge fixture');
  const epochConfig = { ...config['bridge-providers'].epoch };
  if (allocatorUrl === undefined) delete epochConfig.allocatorUrl;
  else epochConfig.allocatorUrl = allocatorUrl;
  return {
    ...snapshot,
    config: {
      ...config,
      'bridge-providers': {
        ...config['bridge-providers'],
        epoch: epochConfig
      }
    },
    derived: {
      ...derived,
      epoch: {
        ...derived.epoch,
        allocatorAccount: accountId === undefined ? { state: 'absent' } : { state: 'ok', value: { accountId } }
      }
    }
  };
}

beforeEach(() => {
  mockGetBridgeConfigSnapshot.mockReturnValue(TEST_BRIDGE_CONFIG_SNAPSHOT);
});

/**
 * The gating is asymmetric on purpose: only the DESTINATION leg can declare
 * success, because a completed SOURCE leg just means the collateral was picked
 * up — the leg it pays for may still be pending, or may yet fail.
 */
describe('resolveEarnIntentOutcome', () => {
  it('is done only when the destination leg reports terminal success', () => {
    const { outcome, destination, failedLeg } = resolveEarnIntentOutcome(
      [
        { chainId: MIDEN_CHAIN, status: 'pending' },
        { chainId: SEPOLIA, status: 'completed', transactionHash: '0xdest' }
      ],
      SEPOLIA
    );
    expect(outcome).toBe('done');
    expect(failedLeg).toBeUndefined();
    expect(destination?.transactionHash).toBe('0xdest');
  });

  it('stays pending when only the source leg completed (no last-entry fallback)', () => {
    // The old code read "any leg done ⇒ done", which settled the row on the
    // source leg alone. The destination entry here is the LAST entry too, so a
    // last-entry fallback would also have been wrong.
    const { outcome, failedLeg } = resolveEarnIntentOutcome(
      [
        { chainId: MIDEN_CHAIN, status: 'completed' },
        { chainId: SEPOLIA, status: 'pending' }
      ],
      SEPOLIA
    );
    expect(outcome).toBe('pending');
    expect(failedLeg).toBeUndefined();
  });

  it('stays pending when the destination leg has not appeared yet', () => {
    const { outcome, destination, failedLeg } = resolveEarnIntentOutcome(
      [{ chainId: MIDEN_CHAIN, status: 'completed' }],
      SEPOLIA
    );
    expect(outcome).toBe('pending');
    expect(failedLeg).toBeUndefined();
    expect(destination).toBeUndefined();
  });

  it('fails on a destination-leg failure', () => {
    const { outcome, failedLeg } = resolveEarnIntentOutcome(
      [
        { chainId: MIDEN_CHAIN, status: 'completed' },
        { chainId: SEPOLIA, status: 'reverted' }
      ],
      SEPOLIA
    );
    expect(outcome).toBe('failed');
    expect(failedLeg).toBe('destination');
  });

  it('fails on a terminal failure of ANY leg -- a reverted source can never be filled', () => {
    const { outcome, failedLeg } = resolveEarnIntentOutcome(
      [
        { chainId: MIDEN_CHAIN, status: 'expired' },
        { chainId: SEPOLIA, status: 'pending' }
      ],
      SEPOLIA
    );
    expect(outcome).toBe('failed');
    expect(failedLeg).toBe('source');
  });

  it('attributes a failed duplicate destination entry to destination', () => {
    const { outcome, failedLeg } = resolveEarnIntentOutcome(
      [
        { chainId: SEPOLIA, status: 'pending' },
        { chainId: SEPOLIA, status: 'failed' }
      ],
      SEPOLIA
    );
    expect(outcome).toBe('failed');
    expect(failedLeg).toBe('destination');
  });

  it('prefers a failed duplicate destination entry even when a failed source entry precedes it', () => {
    const { outcome, failedLeg } = resolveEarnIntentOutcome(
      [
        { chainId: MIDEN_CHAIN, status: 'failed' },
        { chainId: SEPOLIA, status: 'pending' },
        { chainId: SEPOLIA, status: 'failed' }
      ],
      SEPOLIA
    );
    expect(outcome).toBe('failed');
    expect(failedLeg).toBe('destination');
  });

  it('leaves failedLeg undefined when a failed entry has a missing or non-numeric chainId', () => {
    const missing = resolveEarnIntentOutcome([{ status: 'failed' }], SEPOLIA);
    expect(missing.outcome).toBe('failed');
    expect(missing.failedLeg).toBeUndefined();
    const stringChain = resolveEarnIntentOutcome(
      [{ chainId: String(SEPOLIA) as unknown as number, status: 'failed' }],
      SEPOLIA
    );
    expect(stringChain.outcome).toBe('failed');
    expect(stringChain.failedLeg).toBeUndefined();
  });

  it('matches statuses case-insensitively and treats an empty result set as pending', () => {
    expect(resolveEarnIntentOutcome([{ chainId: SEPOLIA, status: 'COMPLETED' }], SEPOLIA).outcome).toBe('done');
    expect(resolveEarnIntentOutcome([], SEPOLIA).outcome).toBe('pending');
  });

  it('picks the first non-destination entry as the source leg', () => {
    const { source } = resolveEarnIntentOutcome(
      [
        { chainId: MIDEN_CHAIN, status: 'completed', transactionHash: '0xsource' },
        { chainId: SEPOLIA, status: 'completed' }
      ],
      SEPOLIA
    );
    expect(source?.transactionHash).toBe('0xsource');
  });
});

const mockGetSdk = getEpochReadOnlySdk as jest.MockedFunction<typeof getEpochReadOnlySdk>;
const mockUpdateStatus = updateEarnDepositStatus as jest.MockedFunction<typeof updateEarnDepositStatus>;

function sdkReturning(results: unknown[]) {
  const getIntentStatus = jest.fn().mockResolvedValue(results);
  mockGetSdk.mockResolvedValue({ getIntentStatus } as never);
  return getIntentStatus;
}

describe('pollEarnIntentStatus', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    clearPollRegistryForTests();
    wireRows([depositRow()]);
  });
  afterEach(() => {
    clearPollRegistryForTests();
    jest.useRealTimers();
  });

  const runTick = async (results: unknown[]) => {
    sdkReturning(results);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10 });
    await jest.advanceTimersByTimeAsync(10);
  };

  it('does not query an intent whose persisted row became restored before the first tick', async () => {
    wireRows([depositRow({ restoredFromBackup: true })]);
    const status = sdkReturning([{ chainId: SEPOLIA, status: 'completed' }]);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10 });
    await jest.advanceTimersByTimeAsync(10);
    expect(status).not.toHaveBeenCalled();
    expect(mockUpdateStatus).not.toHaveBeenCalled();
  });

  it('does not settle the row while only the Miden source leg completed', async () => {
    await runTick([
      { chainId: MIDEN_CHAIN, status: 'completed' },
      { chainId: SEPOLIA, status: 'pending' }
    ]);
    expect(mockUpdateStatus).not.toHaveBeenCalled();
  });

  it('confirms with the destination hash once the Sepolia leg settles', async () => {
    await runTick([
      { chainId: MIDEN_CHAIN, status: 'completed', transactionHash: '0xsource' },
      { chainId: SEPOLIA, status: 'completed', transactionHash: '0xdest' }
    ]);
    expect(mockUpdateStatus).toHaveBeenCalledWith(
      'TX1',
      'confirmed',
      { evmTxHash: '0xdest' },
      { owner: SPONSOR, nonce: 'N1' }
    );
  });

  it('falls back to the source hash on a source-side failure', async () => {
    await runTick([{ chainId: MIDEN_CHAIN, status: 'failed', transactionHash: '0xsource' }]);
    expect(mockUpdateStatus).toHaveBeenCalledWith(
      'TX1',
      'failed',
      { evmTxHash: '0xsource' },
      { owner: SPONSOR, nonce: 'N1' }
    );
  });

  it('is a no-op when a poll for the same nonce is already live', async () => {
    const getIntentStatus = sdkReturning([{ chainId: SEPOLIA, status: 'pending' }]);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10 });
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10 });
    await jest.advanceTimersByTimeAsync(10);
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
  });

  it('releases the nonce key on a terminal outcome so a later kick can restart', async () => {
    await runTick([{ chainId: SEPOLIA, status: 'completed', transactionHash: '0xdest' }]);
    const getIntentStatus = sdkReturning([{ chainId: SEPOLIA, status: 'pending' }]);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10 });
    await jest.advanceTimersByTimeAsync(10);
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
  });

  it('keeps ownership through the cooldown after a bounded burst', async () => {
    const getIntentStatus = sdkReturning([{ chainId: SEPOLIA, status: 'pending' }]);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10, maxAttempts: 1 });
    await jest.advanceTimersByTimeAsync(10);
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10 });
    await jest.advanceTimersByTimeAsync(29_999);
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(getIntentStatus).toHaveBeenCalledTimes(2);
  });

  const staleRows: Array<[string, () => DepositRow[]]> = [
    [
      'terminal',
      () => [depositRow({ extraInputs: { epochStatus: 'confirmed', evmRecipient: SPONSOR, intentNonce: 'N1' } })]
    ],
    ['restored', () => [depositRow({ restoredFromBackup: true })]],
    ['deleted', () => []],
    ['wrong type', () => [depositRow({ type: 'send' })]],
    [
      'owner changed',
      () => [
        depositRow({
          extraInputs: {
            epochStatus: 'pending',
            evmRecipient: '0x2222222222222222222222222222222222222222',
            intentNonce: 'N1'
          }
        })
      ]
    ],
    [
      'nonce changed',
      () => [depositRow({ extraInputs: { epochStatus: 'pending', evmRecipient: SPONSOR, intentNonce: 'N2' } })]
    ]
  ];

  it.each(staleRows)('does not query a %s row before a request', async (_kind, replacement) => {
    wireRows(replacement());
    const getIntentStatus = sdkReturning([{ chainId: SEPOLIA, status: 'completed' }]);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10 });
    await jest.advanceTimersByTimeAsync(10);
    expect(getIntentStatus).not.toHaveBeenCalled();
    expect(mockUpdateStatus).not.toHaveBeenCalled();
  });

  it.each(staleRows)('discards a status response after the row becomes %s', async (_kind, replacement) => {
    const response = deferred<unknown[]>();
    const getIntentStatus = sdkReturning([]);
    getIntentStatus.mockReturnValue(response.promise);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10 });
    await jest.advanceTimersByTimeAsync(10);
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
    wireRows(replacement());
    response.resolve([{ chainId: SEPOLIA, status: 'completed' }]);
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(mockUpdateStatus).not.toHaveBeenCalled();
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
  });

  it('finishes a txId-free poll without a database write', async () => {
    const getIntentStatus = sdkReturning([{ chainId: SEPOLIA, status: 'completed' }]);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', intervalMs: 10 });
    await jest.advanceTimersByTimeAsync(100);
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
    expect(mockUpdateStatus).not.toHaveBeenCalled();
  });

  it('keeps terminal ownership until the writer settles and releases it after rejection', async () => {
    const write = deferred<void>();
    mockUpdateStatus.mockReturnValueOnce(write.promise);
    const getIntentStatus = sdkReturning([{ chainId: SEPOLIA, status: 'completed' }]);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10 });
    await jest.advanceTimersByTimeAsync(10);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10 });
    await jest.advanceTimersByTimeAsync(100);
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
    const warning = jest.spyOn(console, 'warn').mockImplementation();
    write.reject(new Error('write unavailable'));
    await jest.advanceTimersByTimeAsync(0);
    pollEarnIntentStatus({ sponsorAddress: SPONSOR, nonce: 'N1', txId: 'TX1', intervalMs: 10 });
    await jest.advanceTimersByTimeAsync(10);
    expect(getIntentStatus).toHaveBeenCalledTimes(2);
    warning.mockRestore();
  });
});

interface DepositRow {
  id: string;
  type: string;
  status: number;
  extraInputs?: Record<string, unknown>;
  restoredFromBackup?: boolean;
}

function wireRows(rows: DepositRow[]) {
  jest.mocked(Repo.transactions.where).mockImplementation(
    jest.fn().mockImplementation(({ id }: { id: string }) => ({
      first: jest.fn().mockImplementation(async () => rows.find(row => row.id === id))
    }))
  );
  (Repo.transactions.filter as jest.Mock).mockImplementation((predicate: (tx: DepositRow) => boolean) => ({
    toArray: jest.fn().mockResolvedValue(rows.filter(predicate))
  }));
}

const COMPLETED = 2;

const depositRow = (overrides: Partial<DepositRow> = {}): DepositRow => ({
  id: 'TX1',
  type: 'earn-deposit',
  status: COMPLETED,
  extraInputs: { epochStatus: 'pending', intentNonce: 'N1', evmRecipient: SPONSOR },
  ...overrides
});

describe('reconcileEarnDeposits', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    clearPollRegistryForTests();
  });
  afterEach(() => {
    clearPollRegistryForTests();
    jest.useRealTimers();
  });

  const deps = () => ({ getSdk: jest.fn(), updateStatus: jest.fn().mockResolvedValue(undefined) });
  const withStatus = (d: ReturnType<typeof deps>, results: unknown[]) => {
    d.getSdk.mockResolvedValue({ getIntentStatus: jest.fn().mockResolvedValue(results) });
    return d;
  };

  it('settles a stranded row through its immediate owned first request', async () => {
    wireRows([depositRow()]);
    const d = withStatus(deps(), [
      { chainId: MIDEN_CHAIN, status: 'completed', transactionHash: '0xsource' },
      { chainId: SEPOLIA, status: 'completed', transactionHash: '0xdest' }
    ]);
    await reconcileEarnDeposits(d);
    await jest.advanceTimersByTimeAsync(0);
    expect(d.updateStatus).toHaveBeenCalledWith(
      'TX1',
      'confirmed',
      { evmTxHash: '0xdest' },
      { owner: SPONSOR, nonce: 'N1' }
    );
  });

  it('keeps pending destination status live after the owned initial request', async () => {
    wireRows([depositRow()]);
    const getIntentStatus = jest.fn().mockResolvedValue([{ chainId: MIDEN_CHAIN, status: 'completed' }]);
    const d = { ...deps(), getSdk: jest.fn().mockResolvedValue({ getIntentStatus }) };
    await reconcileEarnDeposits(d);
    await jest.advanceTimersByTimeAsync(0);
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(3000);
    expect(getIntentStatus).toHaveBeenCalledTimes(2);
    expect(d.updateStatus).not.toHaveBeenCalled();
  });

  it('marks a row failed when the intent terminally failed', async () => {
    wireRows([depositRow()]);
    const d = withStatus(deps(), [{ chainId: SEPOLIA, status: 'failed' }]);
    await reconcileEarnDeposits(d);
    await jest.advanceTimersByTimeAsync(0);
    expect(d.updateStatus).toHaveBeenCalledWith('TX1', 'failed', undefined, { owner: SPONSOR, nonce: 'N1' });
  });

  it('skips restored, non-deposit, incomplete, terminal and malformed rows', async () => {
    wireRows([
      depositRow({ id: 'RESTORED', restoredFromBackup: true }),
      depositRow({ id: 'OTHER', type: 'send' }),
      depositRow({ id: 'QUEUED', status: 0 }),
      depositRow({ id: 'DONE', extraInputs: { epochStatus: 'confirmed', intentNonce: 'N1', evmRecipient: SPONSOR } }),
      depositRow({ id: 'DEAD', extraInputs: { epochStatus: 'failed', intentNonce: 'N1', evmRecipient: SPONSOR } }),
      depositRow({ id: 'NONONCE', extraInputs: { epochStatus: 'pending', evmRecipient: SPONSOR } }),
      depositRow({ id: 'BADADDR', extraInputs: { epochStatus: 'pending', intentNonce: 'N1', evmRecipient: 'nope' } }),
      depositRow({ id: 'NOEXTRA', extraInputs: undefined })
    ]);
    const d = withStatus(deps(), [{ chainId: SEPOLIA, status: 'completed' }]);
    await reconcileEarnDeposits(d);
    await jest.advanceTimersByTimeAsync(0);
    expect(d.getSdk).not.toHaveBeenCalled();
  });

  it('retries a status request that never answers once it times out', async () => {
    const warning = jest.spyOn(console, 'warn').mockImplementation();
    wireRows([depositRow()]);
    const getIntentStatus = jest
      .fn()
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValue([{ chainId: SEPOLIA, status: 'failed' }]);
    const d = { ...deps(), getSdk: jest.fn().mockResolvedValue({ getIntentStatus }) };
    await reconcileEarnDeposits(d);
    await jest.advanceTimersByTimeAsync(0);
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(EPOCH_INTENT_STATUS_TIMEOUT_MS + 3000);
    expect(getIntentStatus).toHaveBeenCalledTimes(2);
    expect(getIntentStatus).toHaveBeenLastCalledWith(SPONSOR, 'N1', expect.any(AbortSignal));
    expect(d.updateStatus).toHaveBeenCalledWith('TX1', 'failed', undefined, { owner: SPONSOR, nonce: 'N1' });
    warning.mockRestore();
  });

  it('keeps a deposit pending while the bridge config cannot build the SDK, and settles once it can', async () => {
    const warning = jest.spyOn(console, 'warn').mockImplementation();
    wireRows([depositRow()]);
    const getIntentStatus = jest
      .fn()
      .mockResolvedValue([{ chainId: SEPOLIA, status: 'completed', transactionHash: '0xdest' }]);
    const d = {
      ...deps(),
      getSdk: jest
        .fn()
        .mockRejectedValueOnce(new Error('bridge config unavailable'))
        .mockResolvedValue({ getIntentStatus })
    };

    await reconcileEarnDeposits(d);
    await jest.advanceTimersByTimeAsync(0);
    expect(d.updateStatus).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(3000);
    expect(d.updateStatus).toHaveBeenCalledWith(
      'TX1',
      'confirmed',
      { evmTxHash: '0xdest' },
      { owner: SPONSOR, nonce: 'N1' }
    );
    warning.mockRestore();
  });

  it('starts another identity while the first status request never resolves', async () => {
    wireRows([
      depositRow({ id: 'PARKED' }),
      depositRow({ id: 'OK', extraInputs: { epochStatus: 'pending', evmRecipient: SPONSOR, intentNonce: 'N2' } })
    ]);
    const parked = deferred<unknown[]>();
    const getIntentStatus = jest
      .fn()
      .mockReturnValueOnce(parked.promise)
      .mockResolvedValue([{ chainId: SEPOLIA, status: 'completed' }]);
    const d = { ...deps(), getSdk: jest.fn().mockResolvedValue({ getIntentStatus }) };
    await reconcileEarnDeposits(d);
    await jest.advanceTimersByTimeAsync(0);
    expect(getIntentStatus).toHaveBeenCalledTimes(2);
    expect(d.updateStatus).toHaveBeenCalledWith('OK', 'confirmed', undefined, { owner: SPONSOR, nonce: 'N2' });
  });

  it('keeps two realms on one SDK stream through exhausted bursts and owner teardown', async () => {
    wireRows([depositRow()]);
    const locks = new SharedEarnLocks();
    const first = createIntentPollCoordinator({ getLocks: () => locks });
    const second = createIntentPollCoordinator({ getLocks: () => locks });
    const getIntentStatus = jest.fn().mockRejectedValue(new Error('offline'));
    const warning = jest.spyOn(console, 'warn').mockImplementation();
    const d = { ...deps(), getSdk: jest.fn().mockResolvedValue({ getIntentStatus }) };
    const startIn = (coordinator: typeof first) =>
      reconcileEarnDeposits({
        ...d,
        startStatusPoll: args =>
          pollEarnIntentStatus({
            ...args,
            intervalMs: 10,
            maxAttempts: 1,
            deps: { ...d, startPoll: coordinator.startIntentPoll }
          })
      });
    await Promise.all([startIn(first), startIn(second)]);
    await jest.advanceTimersByTimeAsync(0);
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(15_000);
    await startIn(second);
    await jest.advanceTimersByTimeAsync(14_999);
    expect(getIntentStatus).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(getIntentStatus).toHaveBeenCalledTimes(2);
    await startIn(second);
    await jest.advanceTimersByTimeAsync(59_999);
    expect(getIntentStatus).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(getIntentStatus).toHaveBeenCalledTimes(3);
    first.dispose();
    await jest.advanceTimersByTimeAsync(0);
    await startIn(second);
    await jest.advanceTimersByTimeAsync(0);
    expect(getIntentStatus).toHaveBeenCalledTimes(4);
    second.dispose();
    warning.mockRestore();
  });
});

const mockGetBlock = getCurrentMidenBlock as jest.MockedFunction<typeof getCurrentMidenBlock>;
const mockCreateEarnP2IDENote = createEarnP2IDENote as jest.MockedFunction<typeof createEarnP2IDENote>;

/**
 * The amount/address validation is the wallet's only guard against minting a
 * collateral note for a zero/invalid deposit — a regression that dropped either
 * would strand user funds, so each guard gets an explicit test that fails if the
 * guard is removed. (Guardian accounts are supported: the collateral note is a
 * recallable P2IDE built as a custom proposal in `generateTransaction` — covered
 * by transactions.guardian.test.ts, not here.)
 */
describe('openEarnPosition guards', () => {
  /** The deposit with a review quoted for exactly that deposit: 0.9917 of 1 USDC, floor 1% under it. */
  const baseArgs = (overrides: Partial<Omit<OpenEarnPositionArgs, 'review'>> = {}): OpenEarnPositionArgs => {
    const args = {
      amount: 1_000_000n,
      collateral: TEST_MIDEN_USDC,
      evmAddress: SPONSOR,
      market: TEST_EARN_MARKET,
      protocol: 'dummy-lending' as const,
      senderPublicKey: 'mtst1sender',
      deps: { signTransaction: jest.fn(), guardianProvider: {} } as never,
      onRowCreated: jest.fn(),
      ...overrides
    };
    const review: EarnDepositReview = {
      amountAtomic: args.amount.toString(),
      collateralFaucetId: args.collateral.faucetId,
      marketUid: args.market.marketUid,
      allocatorUrl: TEST_ALLOCATOR_URL,
      outputDecimals: 6,
      expectedAtomic: '991700',
      minimumAtomic: '981783',
      expiresAt: Date.now() + 60_000
    };
    return { ...args, review };
  };
  const QUOTE = { success: true, tokenOut: '991700' };

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetBlock.mockResolvedValue(1000);
  });

  it('rejects a non-positive deposit amount before any SDK work', async () => {
    await expect(openEarnPosition(baseArgs({ amount: 0n }))).rejects.toThrow(
      'Deposit amount must be greater than zero.'
    );

    expect(mockGetSdk).not.toHaveBeenCalled();
  });

  it('rejects an invalid EVM address before any SDK work', async () => {
    await expect(openEarnPosition(baseArgs({ evmAddress: 'not-an-address' }))).rejects.toThrow('valid EVM address');

    expect(mockGetSdk).not.toHaveBeenCalled();
  });

  it('lets a valid deposit past the guards and into SDK setup', async () => {
    const args = baseArgs();
    // Fail at the first SDK call so the assertion is only that the guards were cleared.
    mockGetSdk.mockResolvedValue({ getTaskData: jest.fn().mockRejectedValue(new Error('stop')) } as never);

    await expect(openEarnPosition(args)).rejects.toThrow('stop');

    expect(mockGetSdk).toHaveBeenCalledWith(SPONSOR, 'https://allocator.test');
  });

  it('keeps the captured allocator URL and account after the effective network changes', async () => {
    const changedSnapshot = bridgeSnapshot('https://other-allocator.test', '0x0000000000000000000000000000ee');
    mockCreateEarnP2IDENote.mockResolvedValue({ success: true, noteId: 'note-1', txId: 'tx-1' });
    mockGetSdk.mockResolvedValue({
      getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
      getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
      solveIntent: jest.fn(async options => {
        mockGetBridgeConfigSnapshot.mockReturnValue(changedSnapshot);
        await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
        return { nonce: 'nonce-1' };
      })
    } as never);

    await expect(openEarnPosition(baseArgs())).resolves.toEqual({ txId: 'tx-1' });

    expect(mockGetSdk).toHaveBeenCalledWith(SPONSOR, TEST_ALLOCATOR_URL);
    expect(mockCreateEarnP2IDENote).toHaveBeenCalledWith(
      expect.objectContaining({ allocatorUrl: TEST_ALLOCATOR_URL, allocatorId: TEST_ALLOCATOR_ACCOUNT })
    );
  });

  it('threads the exact authorization through intent preparation and preserves final rejection', async () => {
    const spendingLimitAuthorization = {
      kind: 'usd' as const,
      id: 'authorization-1',
      accountId: 'mtst1sender',
      usdAmount: 1_000_000n,
      spendsDigest: 'digest-1',
      revision: 'revision-1',
      issuedAt: 100,
      expiresAt: 220
    };
    const error = {
      code: 'SPENDING_LIMIT_AUTHORIZATION_REQUIRED',
      assessment: {
        accountId: 'mtst1sender',
        usdAmount: 1_000_000n,
        revision: 'revision-2',
        assessedAt: 240,
        breach: { spent: 1n, proposedTotal: 1_000_001n, limit: 2n, overBy: 999_999n, resetAt: null }
      }
    };
    mockCreateEarnP2IDENote.mockRejectedValue(error);
    mockGetSdk.mockResolvedValue({
      getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
      getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
      solveIntent: jest.fn(async options => {
        await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
        return { nonce: 'nonce-1' };
      })
    } as never);

    await expect(openEarnPosition(baseArgs({ spendingLimitAuthorization }))).rejects.toBe(error);
    expect(mockCreateEarnP2IDENote).toHaveBeenCalledWith(
      expect.objectContaining({
        spendingLimitAuthorization,
        protocol: 'dummy-lending',
        chainId: TEST_EARN_MARKET.chainId
      })
    );
    expect(mockUpdateStatus).not.toHaveBeenCalled();
  });

  it('builds the intent for the market it is given, locking the collateral it was reviewed with', async () => {
    const getTaskData = jest.fn().mockRejectedValue(new Error('stop'));
    mockGetSdk.mockResolvedValue({ getTaskData } as never);

    await expect(
      openEarnPosition(baseArgs({ collateral: { ...TEST_MIDEN_USDC, faucetId: '0xreviewed' } }))
    ).rejects.toThrow('stop');

    expect(getTaskData).toHaveBeenCalledWith(
      expect.objectContaining({
        intentData: expect.objectContaining({
          outputTokenAddress: TEST_EARN_MARKET.underlying,
          destinationChainId: String(TEST_EARN_MARKET.chainId),
          protocolHashIdentifier: TEST_EARN_MARKET.protocolHash
        }),
        extraData: expect.objectContaining({ marketUid: TEST_EARN_MARKET.marketUid, midenFaucetId: '0xreviewed' })
      })
    );
  });

  it("names the chosen vault's market, not the default market", async () => {
    const getTaskData = jest.fn().mockRejectedValue(new Error('stop'));
    mockGetSdk.mockResolvedValue({ getTaskData } as never);
    const market = earnMarketForVault({
      marketUid: 'AAVE_V3:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      lenderKey: 'AAVE_V3',
      lenderFamily: 'AAVE_V3',
      lenderName: 'Aave V3',
      marketName: 'Aave V3 USDC',
      logoUri: '',
      chainId: '8453',
      underlying: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', decimals: 6 },
      depositApr: 3.75,
      aprTotal: 5.2,
      canOpen: true,
      listing: AAVE_V3_LISTING
    });

    await expect(openEarnPosition(baseArgs({ market }))).rejects.toThrow('stop');

    expect(getEarnMarket).not.toHaveBeenCalled();
    expect(getTaskData).toHaveBeenCalledWith(
      expect.objectContaining({
        intentData: expect.objectContaining({
          outputTokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          destinationChainId: '8453',
          // The protocol string the document lists the vault with.
          protocolHashIdentifier: keccak256(toBytes('1delta'))
        }),
        extraData: expect.objectContaining({ marketUid: 'AAVE_V3:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' })
      })
    );
  });

  it('forwards the selected vault protocol and chain into the deposit note', async () => {
    const market = earnMarketForVault({
      marketUid: 'AAVE_V3:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      lenderKey: 'AAVE_V3',
      lenderFamily: 'AAVE_V3',
      lenderName: 'Aave V3',
      marketName: 'Aave V3 USDC',
      logoUri: '',
      chainId: '8453',
      underlying: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', decimals: 6 },
      depositApr: 3.75,
      aprTotal: 5.2,
      canOpen: true,
      listing: AAVE_V3_LISTING
    });
    mockGetSdk.mockResolvedValue({
      getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
      getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
      solveIntent: jest.fn(async options => {
        await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
        return { nonce: 'nonce-1' };
      })
    } as never);
    mockCreateEarnP2IDENote.mockRejectedValue(new Error('stop-after-forward'));

    await expect(openEarnPosition(baseArgs({ market, protocol: '1delta' }))).rejects.toThrow('stop-after-forward');

    expect(mockCreateEarnP2IDENote).toHaveBeenCalledWith(
      expect.objectContaining({
        protocol: '1delta',
        chainId: 8453,
        marketUid: 'AAVE_V3:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
      })
    );
  });

  describe('the collateral note request', () => {
    let noteResult: unknown;

    const requestNote = (faucet: string, amount: string, allocatorId: string) => {
      mockGetSdk.mockResolvedValue({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn(async options => {
          noteResult = await options.createMidenP2IDENote(faucet, amount, allocatorId, 5_000, [1n]);
          return { nonce: 'nonce-1' };
        })
      } as never);
    };

    beforeEach(() => {
      noteResult = undefined;
      mockCreateEarnP2IDENote.mockResolvedValue({ success: true, noteId: 'note-1', txId: 'tx-1' });
    });

    it('builds the note for the reviewed collateral, the reviewed amount and the configured allocator', async () => {
      requestNote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT);

      await expect(openEarnPosition(baseArgs())).resolves.toEqual({ txId: 'tx-1' });

      expect(noteResult).toEqual({ success: true, noteId: 'note-1' });
      expect(mockCreateEarnP2IDENote).toHaveBeenCalledWith(
        expect.objectContaining({
          faucetId: TEST_MIDEN_USDC.faucetId,
          amount: '1000000',
          allocatorId: TEST_ALLOCATOR_ACCOUNT
        })
      );
    });

    it.each([
      ['another faucet', '0x0000000000000000000000000000ff', '1000000', TEST_ALLOCATOR_ACCOUNT, 'faucet'],
      ['another amount', TEST_MIDEN_USDC.faucetId, '999999', TEST_ALLOCATOR_ACCOUNT, 'amount'],
      ['another allocator', TEST_MIDEN_USDC.faucetId, '1000000', '0x0000000000000000000000000000ee', 'allocator']
    ])('builds no note for %s and fails with the named error', async (_label, faucet, amount, allocatorId, field) => {
      requestNote(faucet, amount, allocatorId);

      const failure = openEarnPosition(baseArgs());
      await expect(failure).rejects.toBeInstanceOf(EpochCollateralNoteMismatchError);
      await expect(failure).rejects.toMatchObject({ field });

      expect(noteResult).toEqual({ success: false });
      expect(mockCreateEarnP2IDENote).not.toHaveBeenCalled();
      expect(mockUpdateStatus).not.toHaveBeenCalled();
    });
  });

  it('refuses before any SDK work while the config names no allocator, as a rejection the flow catches', async () => {
    const snapshot = bridgeSnapshot(undefined, TEST_ALLOCATOR_ACCOUNT);
    expect(snapshot.config?.['bridge-providers'].epoch).not.toHaveProperty('allocatorUrl');
    mockGetBridgeConfigSnapshot.mockReturnValue(snapshot);
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = openEarnPosition(baseArgs());
    }).not.toThrow();
    await expect(pending).rejects.toMatchObject({ name: 'BridgeConfigUnavailableError', value: 'epoch.allocatorUrl' });
    expect(mockGetSdk).not.toHaveBeenCalled();
  });

  describe('the reviewed floor (#1350)', () => {
    const sdkQuoting = (quote: unknown) => {
      const sdk = {
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(quote),
        solveIntent: jest.fn(async options => {
          await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
          return { nonce: 'nonce-1' };
        })
      };
      mockGetSdk.mockResolvedValue(sdk as never);
      return sdk;
    };

    beforeEach(() => {
      mockCreateEarnP2IDENote.mockResolvedValue({ success: true, noteId: 'note-1', txId: 'tx-1' });
    });

    it('sends the reviewed floor as the intent minimum, never zero', async () => {
      const sdk = sdkQuoting(QUOTE);

      await expect(openEarnPosition(baseArgs())).resolves.toEqual({ txId: 'tx-1' });

      expect(sdk.getTaskData).toHaveBeenCalledWith(
        expect.objectContaining({ intentData: expect.objectContaining({ minTokenOut: '981783' }) })
      );
    });

    it.each([
      ['a credit below the floor', { success: true, tokenOut: '981782' }],
      ['no credit', { success: true }],
      ['a credit that is not an amount', { success: true, tokenOut: 'abc' }]
    ])('refuses %s before the collateral note exists', async (_label, quote) => {
      const sdk = sdkQuoting(quote);

      await expect(openEarnPosition(baseArgs())).rejects.toBeInstanceOf(EarnDepositReviewChangedError);

      expect(sdk.solveIntent).not.toHaveBeenCalled();
      expect(mockCreateEarnP2IDENote).not.toHaveBeenCalled();
    });

    it('takes a credit Epoch gives as a decimal amount', async () => {
      sdkQuoting({ success: true, tokenOut: '0.9917' });

      await expect(openEarnPosition(baseArgs())).resolves.toEqual({ txId: 'tx-1' });
    });

    it.each<[string, (review: EarnDepositReview) => EarnDepositReview]>([
      ['another amount', review => ({ ...review, amountAtomic: '2000000' })],
      ['another collateral', review => ({ ...review, collateralFaucetId: '0xother' })],
      ['another market', review => ({ ...review, marketUid: 'AAVE_V3:1:0xother' })],
      ['a zero floor', review => ({ ...review, minimumAtomic: '0' })],
      ['a non-integer floor', review => ({ ...review, minimumAtomic: 'abc' })]
    ])('refuses a review quoted for %s before any SDK work', async (_label, change) => {
      const args = baseArgs();

      await expect(openEarnPosition({ ...args, review: change(args.review) })).rejects.toBeInstanceOf(
        EarnDepositReviewChangedError
      );

      expect(mockGetSdk).not.toHaveBeenCalled();
    });

    it('refuses a review quoted on another allocator', async () => {
      const args = baseArgs();
      const sdk = sdkQuoting(QUOTE);

      await expect(
        openEarnPosition({ ...args, review: { ...args.review, allocatorUrl: 'https://other-allocator.test' } })
      ).rejects.toBeInstanceOf(EarnDepositReviewChangedError);

      expect(sdk.getIntentQuote).not.toHaveBeenCalled();
    });

    it.each<[string, () => Promise<unknown>, unknown]>([
      [
        'quote success: false with sub-floor zero fallback',
        () => Promise.resolve({ success: false, error: 'insufficient output' }),
        { success: true, tokenOut: '981782' }
      ],
      [
        'rejected quote promise with missing zero fallback tokenOut',
        () => Promise.reject(new Error('floor refused')),
        { success: true }
      ]
    ])('refuses with EarnDepositReviewChangedError on %s', async (_label, onFloored, onZero) => {
      const sdk = {
        getTaskData: jest.fn(async (params: { intentData: { minTokenOut: string } }) => ({
          taskTypeString: 'task',
          intentData: { minTokenOut: params.intentData.minTokenOut }
        })),
        getIntentQuote: jest.fn((req: { intentData: { minTokenOut: string } }) =>
          req.intentData.minTokenOut === '0' ? Promise.resolve(onZero) : onFloored()
        ),
        solveIntent: jest.fn()
      };
      mockGetSdk.mockResolvedValue(sdk as never);

      await expect(openEarnPosition(baseArgs())).rejects.toBeInstanceOf(EarnDepositReviewChangedError);

      expect(sdk.getTaskData).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ intentData: expect.objectContaining({ minTokenOut: '981783' }) })
      );
      expect(sdk.getTaskData).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ intentData: expect.objectContaining({ minTokenOut: '0' }) })
      );
      expect(sdk.solveIntent).not.toHaveBeenCalled();
      expect(mockCreateEarnP2IDENote).not.toHaveBeenCalled();
    });

    it('propagates the original quote error when the zero-floor probe also fails', async () => {
      const sdk = {
        getTaskData: jest.fn(async (params: { intentData: { minTokenOut: string } }) => ({
          taskTypeString: 'task',
          intentData: { minTokenOut: params.intentData.minTokenOut }
        })),
        getIntentQuote: jest.fn((req: { intentData: { minTokenOut: string } }) =>
          req.intentData.minTokenOut === '0'
            ? Promise.reject(new Error('probe outage'))
            : Promise.resolve({ success: false, error: 'allocator unreachable' })
        ),
        solveIntent: jest.fn()
      };
      mockGetSdk.mockResolvedValue(sdk as never);

      await expect(openEarnPosition(baseArgs())).rejects.toThrow('allocator unreachable');
      expect(sdk.solveIntent).not.toHaveBeenCalled();
      expect(mockCreateEarnP2IDENote).not.toHaveBeenCalled();
    });

    it('propagates the original quote error without solving when zero-floor probe still meets minimum', async () => {
      const sdk = {
        getTaskData: jest.fn(async (params: { intentData: { minTokenOut: string } }) => ({
          taskTypeString: 'task',
          intentData: { minTokenOut: params.intentData.minTokenOut }
        })),
        getIntentQuote: jest.fn((req: { intentData: { minTokenOut: string } }) =>
          req.intentData.minTokenOut === '0'
            ? Promise.resolve({ success: true, tokenOut: '991700' })
            : Promise.reject(new Error('floor check rejected'))
        ),
        solveIntent: jest.fn()
      };
      mockGetSdk.mockResolvedValue(sdk as never);

      await expect(openEarnPosition(baseArgs())).rejects.toThrow('floor check rejected');
      expect(sdk.solveIntent).not.toHaveBeenCalled();
      expect(mockCreateEarnP2IDENote).not.toHaveBeenCalled();
    });
  });

  describe('getEarnQuote / buildEarnIntent abort boundaries', () => {
    const sponsorAddress: `0x${string}` = '0x1111111111111111111111111111111111111111';
    const quoteParams = {
      midenSourceAccount: 'mtst1sender',
      midenFaucetId: TEST_MIDEN_USDC.faucetId,
      depositAmount: '1000000',
      evmRecipient: sponsorAddress,
      midenReclaimHeight: 5_000,
      market: TEST_EARN_MARKET,
      minTokenOut: '0'
    };

    const scheduleMicrotaskAbort = (c: AbortController, hops = 1) => {
      let p = Promise.resolve();
      for (let i = 0; i < hops; i += 1) p = p.then(() => {});
      void p.then(() => c.abort());
    };

    it('aborts getEarnQuote before entry and around getTaskData and getIntentQuote', async () => {
      const preAbort = new AbortController();
      preAbort.abort();
      const preSdk = { getTaskData: jest.fn(), getIntentQuote: jest.fn() };
      await expect(getEarnQuote(preSdk as never, quoteParams, sponsorAddress, preAbort.signal)).rejects.toMatchObject({
        name: 'AbortError'
      });
      expect(preSdk.getTaskData).not.toHaveBeenCalled();

      const taskAbort = new AbortController();
      const taskDeferred = deferred<{ taskTypeString: string; intentData: Record<string, unknown> }>();
      const taskSdk = { getTaskData: jest.fn(() => taskDeferred.promise), getIntentQuote: jest.fn() };
      const pendingTaskQuote = getEarnQuote(taskSdk as never, quoteParams, sponsorAddress, taskAbort.signal);
      taskAbort.abort();
      await expect(pendingTaskQuote).rejects.toMatchObject({ name: 'AbortError' });
      expect(taskSdk.getIntentQuote).not.toHaveBeenCalled();

      const taskMicroAbort = new AbortController();
      const taskMicroSdk = {
        getTaskData: jest.fn(async () => {
          scheduleMicrotaskAbort(taskMicroAbort);
          return { taskTypeString: 'task', intentData: {} };
        }),
        getIntentQuote: jest.fn()
      };
      await expect(
        getEarnQuote(taskMicroSdk as never, quoteParams, sponsorAddress, taskMicroAbort.signal)
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(taskMicroSdk.getIntentQuote).not.toHaveBeenCalled();

      const quoteResMicroAbort = new AbortController();
      const quoteResSdk = {
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn(async () => {
          scheduleMicrotaskAbort(quoteResMicroAbort);
          return { success: true, tokenOut: '100' };
        })
      };
      await expect(
        getEarnQuote(quoteResSdk as never, quoteParams, sponsorAddress, quoteResMicroAbort.signal)
      ).rejects.toMatchObject({ name: 'AbortError' });

      const quoteRejMicroAbort = new AbortController();
      const quoteRejSdk = {
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn(async () => {
          scheduleMicrotaskAbort(quoteRejMicroAbort);
          throw new Error('quote rpc error');
        })
      };
      await expect(
        getEarnQuote(quoteRejSdk as never, quoteParams, sponsorAddress, quoteRejMicroAbort.signal)
      ).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('aborts buildEarnIntent around getTaskData and solveIntent without persisting nonce', async () => {
      const preAbort = new AbortController();
      preAbort.abort();
      const preSdk = { getTaskData: jest.fn(), solveIntent: jest.fn() };
      await expect(
        buildEarnIntent(preSdk as never, {
          ...quoteParams,
          createMidenP2IDENote: jest.fn(),
          signal: preAbort.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(preSdk.getTaskData).not.toHaveBeenCalled();

      const taskAbort = new AbortController();
      const taskDeferred = deferred<{ taskTypeString: string; intentData: Record<string, unknown> }>();
      const taskSdk = { getTaskData: jest.fn(() => taskDeferred.promise), solveIntent: jest.fn() };
      const pendingTask = buildEarnIntent(taskSdk as never, {
        ...quoteParams,
        createMidenP2IDENote: jest.fn(),
        signal: taskAbort.signal
      });
      taskAbort.abort();
      await expect(pendingTask).rejects.toMatchObject({ name: 'AbortError' });
      expect(taskSdk.solveIntent).not.toHaveBeenCalled();

      const taskMicroAbort = new AbortController();
      const taskMicroSdk = {
        getTaskData: jest.fn(async () => {
          scheduleMicrotaskAbort(taskMicroAbort);
          return { taskTypeString: 'task', intentData: {} };
        }),
        solveIntent: jest.fn()
      };
      await expect(
        buildEarnIntent(taskMicroSdk as never, {
          ...quoteParams,
          createMidenP2IDENote: jest.fn(),
          signal: taskMicroAbort.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(taskMicroSdk.solveIntent).not.toHaveBeenCalled();

      const solveResMicroAbort = new AbortController();
      const persistNonceSpy = jest.fn(async () => {});
      const solveResSdk = {
        solveIntent: jest.fn(async () => {
          scheduleMicrotaskAbort(solveResMicroAbort);
          return { nonce: 'n-micro' };
        })
      };
      await expect(
        buildEarnIntent(solveResSdk as never, {
          ...quoteParams,
          preFetchedQuote: { taskTypeString: 'task', intentData: {}, quoteResult: QUOTE as never, params: quoteParams },
          createMidenP2IDENote: jest.fn(),
          persistIntentNonce: persistNonceSpy,
          signal: solveResMicroAbort.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(persistNonceSpy).not.toHaveBeenCalled();

      const solveRejMicroAbort = new AbortController();
      const solveRejSdk = {
        solveIntent: jest.fn(async () => {
          scheduleMicrotaskAbort(solveRejMicroAbort);
          throw new Error('boom');
        })
      };
      await expect(
        buildEarnIntent(solveRejSdk as never, {
          ...quoteParams,
          preFetchedQuote: { taskTypeString: 'task', intentData: {}, quoteResult: QUOTE as never, params: quoteParams },
          createMidenP2IDENote: jest.fn(),
          signal: solveRejMicroAbort.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });

      const upstreamSolveAbortController = new AbortController();
      const upstreamSolveAbortSdk = {
        solveIntent: jest
          .fn()
          .mockRejectedValueOnce(Object.assign(new Error('solve aborted upstream'), { name: 'AbortError' }))
      };
      await expect(
        buildEarnIntent(upstreamSolveAbortSdk as never, {
          ...quoteParams,
          preFetchedQuote: { taskTypeString: 'task', intentData: {}, quoteResult: QUOTE as never, params: quoteParams },
          createMidenP2IDENote: jest.fn(),
          signal: upstreamSolveAbortController.signal
        })
      ).resolves.toMatchObject({ error: 'solve aborted upstream' });
    });
  });

  describe('openEarnPosition abort boundaries', () => {
    const scheduleMicrotaskAbort = (c: AbortController, hops = 1) => {
      let p = Promise.resolve();
      for (let i = 0; i < hops; i += 1) p = p.then(() => {});
      void p.then(() => c.abort());
    };

    const afterSettleAbort = (c: AbortController, hops: number, settle: () => void) => {
      void Promise.resolve().then(() => {
        settle();
        let p = Promise.resolve();
        for (let i = 0; i < hops; i += 1) p = p.then(() => {});
        void p.then(() => c.abort());
      });
    };

    it('aborts pre-note entry, SDK init, and block read before starting quote or task setup', async () => {
      const preAborted = new AbortController();
      preAborted.abort();
      const invalidFloorArgs = baseArgs({ signal: preAborted.signal });
      invalidFloorArgs.review.minimumAtomic = '0';
      await expect(openEarnPosition(invalidFloorArgs)).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockGetSdk).not.toHaveBeenCalled();

      const sdkController = new AbortController();
      const sdkDeferred = deferred<never>();
      mockGetSdk.mockImplementationOnce(() => sdkDeferred.promise);
      const sdkAttempt = openEarnPosition({ ...baseArgs(), signal: sdkController.signal });
      sdkController.abort();
      await expect(sdkAttempt).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockGetBlock).not.toHaveBeenCalled();

      const blockController = new AbortController();
      const blockDeferred = deferred<number>();
      const getTaskData = jest.fn();
      mockGetSdk.mockResolvedValueOnce({ getTaskData, getIntentQuote: jest.fn(), solveIntent: jest.fn() } as never);
      mockGetBlock.mockImplementationOnce(() => blockDeferred.promise);
      const blockAttempt = openEarnPosition({ ...baseArgs(), signal: blockController.signal });
      await waitForTick();
      blockController.abort();
      await expect(blockAttempt).rejects.toMatchObject({ name: 'AbortError' });
      expect(getTaskData).not.toHaveBeenCalled();

      mockGetBlock.mockClear();
      const prepSdkResAbort = new AbortController();
      mockGetSdk.mockImplementationOnce(async () => {
        scheduleMicrotaskAbort(prepSdkResAbort);
        return { getTaskData: jest.fn(), getIntentQuote: jest.fn(), solveIntent: jest.fn() } as never;
      });
      await expect(openEarnPosition({ ...baseArgs(), signal: prepSdkResAbort.signal })).rejects.toMatchObject({
        name: 'AbortError'
      });
      expect(mockGetBlock).not.toHaveBeenCalled();

      const prepBlkResAbort = new AbortController();
      const prepTaskFn = jest.fn();
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: prepTaskFn,
        getIntentQuote: jest.fn(),
        solveIntent: jest.fn()
      } as never);
      mockGetBlock.mockImplementationOnce(async () => {
        scheduleMicrotaskAbort(prepBlkResAbort);
        return 1000;
      });
      await expect(openEarnPosition({ ...baseArgs(), signal: prepBlkResAbort.signal })).rejects.toMatchObject({
        name: 'AbortError'
      });
      expect(prepTaskFn).not.toHaveBeenCalled();
    });

    it('aborts during initial quote, upstream AbortError, and zero-floor probe without building a note', async () => {
      const quoteController = new AbortController();
      const quoteDeferred = deferred<{ success: boolean; tokenOut: string }>();
      const getIntentQuote = jest.fn(() => quoteDeferred.promise);
      const solveIntent = jest.fn();
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote,
        solveIntent
      } as never);
      const quoteAttempt = openEarnPosition({ ...baseArgs(), signal: quoteController.signal });
      await new Promise(r => setTimeout(r, 0));
      quoteController.abort();
      await expect(quoteAttempt).rejects.toMatchObject({ name: 'AbortError' });
      expect(getIntentQuote).toHaveBeenCalledTimes(1);
      expect(solveIntent).not.toHaveBeenCalled();
      expect(mockCreateEarnP2IDENote).not.toHaveBeenCalled();

      const upstreamAbort = Object.assign(new Error('quote aborted upstream'), { name: 'AbortError' });
      const getIntentQuoteAbort = jest.fn().mockRejectedValue(upstreamAbort);
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn(async (p: { intentData: { minTokenOut: string } }) => ({
          taskTypeString: 'task',
          intentData: { minTokenOut: p.intentData.minTokenOut }
        })),
        getIntentQuote: getIntentQuoteAbort,
        solveIntent: jest.fn()
      } as never);
      await expect(openEarnPosition(baseArgs())).rejects.toMatchObject({ name: 'AbortError' });
      expect(getIntentQuoteAbort).toHaveBeenCalledTimes(2);
      expect(getIntentQuoteAbort).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ intentData: expect.objectContaining({ minTokenOut: '0' }) })
      );

      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn(async (p: { intentData: { minTokenOut: string } }) => ({
          taskTypeString: 'task',
          intentData: { minTokenOut: p.intentData.minTokenOut }
        })),
        getIntentQuote: jest.fn((req: { intentData: { minTokenOut: string } }) =>
          req.intentData.minTokenOut === '0'
            ? Promise.resolve({ success: true, tokenOut: '1' })
            : Promise.reject(upstreamAbort)
        ),
        solveIntent: jest.fn()
      } as never);
      await expect(openEarnPosition(baseArgs())).rejects.toBeInstanceOf(EarnDepositReviewChangedError);

      const probeUpstreamAbortController = new AbortController();
      const probeUpstreamAbort = Object.assign(new Error('probe aborted upstream'), { name: 'AbortError' });
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn(async (p: { intentData: { minTokenOut: string } }) => ({
          taskTypeString: 'task',
          intentData: { minTokenOut: p.intentData.minTokenOut }
        })),
        getIntentQuote: jest.fn((req: { intentData: { minTokenOut: string } }) =>
          req.intentData.minTokenOut === '0'
            ? Promise.reject(probeUpstreamAbort)
            : Promise.reject(new Error('slippage rejected'))
        ),
        solveIntent: jest.fn()
      } as never);
      await expect(openEarnPosition({ ...baseArgs(), signal: probeUpstreamAbortController.signal })).rejects.toThrow(
        'slippage rejected'
      );

      const probeAbortController = new AbortController();
      const probeDeferred = deferred<{ success: boolean; tokenOut: string }>();
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn(async (p: { intentData: { minTokenOut: string } }) => ({
          taskTypeString: 'task',
          intentData: { minTokenOut: p.intentData.minTokenOut }
        })),
        getIntentQuote: jest.fn((req: { intentData: { minTokenOut: string } }) =>
          req.intentData.minTokenOut === '0' ? probeDeferred.promise : Promise.reject(new Error('slippage rejected'))
        ),
        solveIntent: jest.fn()
      } as never);
      const probeAttempt = openEarnPosition({ ...baseArgs(), signal: probeAbortController.signal });
      await waitForTick();
      probeAbortController.abort();
      await expect(probeAttempt).rejects.toMatchObject({ name: 'AbortError' });

      const qErrMicroAbort = new AbortController();
      const qErrProbeTask = jest.fn(async (p: { intentData: { minTokenOut: string } }) => ({
        taskTypeString: 'task',
        intentData: { minTokenOut: p.intentData.minTokenOut }
      }));
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: qErrProbeTask,
        getIntentQuote: jest.fn(
          () =>
            new Promise((_resolve, reject) => {
              afterSettleAbort(qErrMicroAbort, 1, () => reject(new Error('quote boom')));
            })
        ),
        solveIntent: jest.fn()
      } as never);
      await expect(openEarnPosition({ ...baseArgs(), signal: qErrMicroAbort.signal })).rejects.toMatchObject({
        name: 'AbortError'
      });
      expect(qErrProbeTask).toHaveBeenCalledTimes(1);

      const probeResMicroAbort = new AbortController();
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn(async (p: { intentData: { minTokenOut: string } }) => ({
          taskTypeString: 'task',
          intentData: { minTokenOut: p.intentData.minTokenOut }
        })),
        getIntentQuote: jest.fn((req: { intentData: { minTokenOut: string } }) => {
          if (req.intentData.minTokenOut === '0') {
            return new Promise(resolve => {
              afterSettleAbort(probeResMicroAbort, 2, () => resolve({ success: true, tokenOut: '1' }));
            });
          }
          return Promise.reject(new Error('slippage rejected'));
        }),
        solveIntent: jest.fn()
      } as never);
      await expect(openEarnPosition({ ...baseArgs(), signal: probeResMicroAbort.signal })).rejects.toMatchObject({
        name: 'AbortError'
      });

      const probeRejMicroAbort = new AbortController();
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn(async (p: { intentData: { minTokenOut: string } }) => ({
          taskTypeString: 'task',
          intentData: { minTokenOut: p.intentData.minTokenOut }
        })),
        getIntentQuote: jest.fn((req: { intentData: { minTokenOut: string } }) => {
          if (req.intentData.minTokenOut === '0') {
            return new Promise((_resolve, reject) => {
              afterSettleAbort(probeRejMicroAbort, 1, () => reject(new Error('probe boom')));
            });
          }
          return Promise.reject(new Error('slippage rejected'));
        }),
        solveIntent: jest.fn()
      } as never);
      await expect(openEarnPosition({ ...baseArgs(), signal: probeRejMicroAbort.signal })).rejects.toMatchObject({
        name: 'AbortError'
      });

      const postQuoteAbort = new AbortController();
      const postQuoteSolve = jest.fn();
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn(async () => {
          scheduleMicrotaskAbort(postQuoteAbort, 1);
          return { success: true, tokenOut: '1' };
        }),
        solveIntent: postQuoteSolve
      } as never);
      await expect(openEarnPosition({ ...baseArgs(), signal: postQuoteAbort.signal })).rejects.toMatchObject({
        name: 'AbortError'
      });
      expect(postQuoteSolve).not.toHaveBeenCalled();
    });

    it('aborts solveIntent cleanly, detaches parent listeners, and propagates price-unavailable rejections (F1)', async () => {
      const solveController = new AbortController();
      const solveDeferred = deferred<{ nonce: string }>();
      let capturedCreateNote:
        | ((
            faucet: string,
            amount: string,
            allocatorId: string,
            recallBlocks: number,
            felts: bigint[]
          ) => Promise<unknown>)
        | undefined;
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn(options => {
          capturedCreateNote = options.createMidenP2IDENote;
          return solveDeferred.promise;
        })
      } as never);
      const solveAttempt = openEarnPosition({ ...baseArgs(), signal: solveController.signal });
      await waitForTick();
      solveController.abort();
      await expect(solveAttempt).rejects.toMatchObject({ name: 'AbortError' });
      if (!capturedCreateNote) throw new Error('expected createMidenP2IDENote');
      await expect(
        capturedCreateNote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n])
      ).resolves.toEqual({ success: false });
      expect(mockCreateEarnP2IDENote).not.toHaveBeenCalled();

      const cleanupController = new AbortController();
      const addListenerSpy = jest.spyOn(cleanupController.signal, 'addEventListener');
      const removeListenerSpy = jest.spyOn(cleanupController.signal, 'removeEventListener');
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn().mockRejectedValue(new Error('solve blew up'))
      } as never);
      await expect(openEarnPosition({ ...baseArgs(), signal: cleanupController.signal })).rejects.toThrow(
        'solve blew up'
      );
      const registeredListeners = addListenerSpy.mock.calls.filter(([ev]) => ev === 'abort').map(([, fn]) => fn);
      expect(registeredListeners.length).toBeGreaterThan(0);
      for (const listener of registeredListeners) {
        expect(removeListenerSpy).toHaveBeenCalledWith('abort', listener);
      }

      // Generic pre-row DB failure returns { success: false } so solveIntent stops with its own error.
      mockCreateEarnP2IDENote.mockResolvedValueOnce({ success: false });
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn(async options => {
          const noteRes = await options.createMidenP2IDENote(
            TEST_MIDEN_USDC.faucetId,
            '1000000',
            TEST_ALLOCATOR_ACCOUNT,
            5_000,
            [1n]
          );
          expect(noteRes).toEqual({ success: false });
          throw new Error('note skipped');
        })
      } as never);
      await expect(openEarnPosition(baseArgs())).rejects.toThrow('note skipped');

      // F1: pre-row SpendingLimitPriceUnavailableError from createEarnP2IDENote rethrows verbatim past buildEarnIntent.
      const priceUnavailableErr = { code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE', symbol: 'USDC' };
      mockCreateEarnP2IDENote.mockRejectedValueOnce(priceUnavailableErr);
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn(async options => {
          const noteRes = await options.createMidenP2IDENote(
            TEST_MIDEN_USDC.faucetId,
            '1000000',
            TEST_ALLOCATOR_ACCOUNT,
            5_000,
            [1n]
          );
          expect(noteRes).toEqual({ success: false });
          throw new Error('should be superseded by noteError');
        })
      } as never);
      await expect(openEarnPosition(baseArgs())).rejects.toBe(priceUnavailableErr);
      expect(mockUpdateStatus).not.toHaveBeenCalled();
    });
  });

  describe('openEarnPosition commit lock', () => {
    it('preserves onRowCreated, nonce persistence, and failed post-row cleanup across handoff', async () => {
      const handoffController = new AbortController();
      mockCreateEarnP2IDENote.mockImplementationOnce(async noteArgs => {
        noteArgs.onRowCreated?.('tx-handoff');
        return { success: true, noteId: 'note-1', txId: 'tx-handoff' };
      });
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn(async options => {
          await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
          return { nonce: 'nonce-handoff' };
        })
      } as never);
      mockUpdateStatus.mockResolvedValue(undefined as never);
      const base = baseArgs({
        onRowCreated: () => handoffController.abort()
      });
      await expect(openEarnPosition({ ...base, signal: handoffController.signal })).resolves.toEqual({
        txId: 'tx-handoff'
      });
      expect(mockUpdateStatus).toHaveBeenCalledWith('tx-handoff', 'pending', { intentNonce: 'nonce-handoff' });

      mockCreateEarnP2IDENote.mockImplementationOnce(async noteArgs => {
        noteArgs.onRowCreated?.('tx-row-preserved');
        return { success: false };
      });
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn(async options => {
          await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
          throw new Error('solve failed post-row');
        })
      } as never);
      await expect(openEarnPosition(baseArgs())).rejects.toThrow('solve failed post-row');
      expect(mockUpdateStatus).toHaveBeenCalledWith('tx-row-preserved', 'failed');

      const postRowSolveAbort = new AbortController();
      mockCreateEarnP2IDENote.mockImplementationOnce(async noteArgs => {
        noteArgs.onRowCreated?.('tx-post-row-abort');
        return { success: true, noteId: 'note-post-row-abort', txId: 'tx-post-row-abort' };
      });
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn(async options => {
          await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
          throw Object.assign(new Error('solve aborted upstream'), { name: 'AbortError' });
        })
      } as never);
      const postRowSolveAbortErr = await openEarnPosition({ ...baseArgs(), signal: postRowSolveAbort.signal }).catch(
        err => err
      );
      expect(postRowSolveAbortErr).toBeInstanceOf(Error);
      expect(postRowSolveAbortErr).not.toMatchObject({ name: 'AbortError' });
      expect((postRowSolveAbortErr as Error).message).toBe('solve aborted upstream');
      expect(mockUpdateStatus).toHaveBeenCalledWith('tx-post-row-abort', 'failed');

      const commitLockAbort = new AbortController();
      const onRowCommittingMock = jest.fn();
      const beforeCommitMock = jest.fn();
      mockCreateEarnP2IDENote.mockImplementationOnce(async noteArgs => {
        noteArgs.beforeCommit?.();
        noteArgs.onRowCommitting?.();
        commitLockAbort.abort();
        await waitForTick();
        expect(noteArgs.signal?.aborted).toBe(false);
        noteArgs.onRowCreated?.('tx-commit-handoff');
        return { success: true, noteId: 'note-1', txId: 'tx-commit-handoff' };
      });
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn(async options => {
          await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
          return { nonce: 'nonce-commit-handoff' };
        })
      } as never);
      await expect(
        openEarnPosition({
          ...baseArgs({
            beforeCommit: beforeCommitMock,
            onRowCommitting: onRowCommittingMock
          }),
          signal: commitLockAbort.signal
        })
      ).resolves.toEqual({ txId: 'tx-commit-handoff' });
      expect(beforeCommitMock).toHaveBeenCalledTimes(1);
      expect(onRowCommittingMock).toHaveBeenCalledTimes(1);
      expect(mockUpdateStatus).toHaveBeenCalledWith('tx-commit-handoff', 'pending', {
        intentNonce: 'nonce-commit-handoff'
      });
    });

    it('unlocks preRowSignal on failed DB commit and propagates non-abort vs aborted commit failures', async () => {
      const failCommitAbort = new AbortController();
      mockCreateEarnP2IDENote.mockImplementationOnce(async noteArgs => {
        noteArgs.onRowCommitting?.();
        failCommitAbort.abort();
        expect(noteArgs.signal?.aborted).toBe(false);
        return { success: false };
      });
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn(async options => {
          await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
          await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
          return { nonce: 'unused' };
        })
      } as never);
      await expect(
        openEarnPosition({
          ...baseArgs(),
          signal: failCommitAbort.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockCreateEarnP2IDENote).toHaveBeenCalledTimes(1);

      mockCreateEarnP2IDENote.mockImplementationOnce(async noteArgs => {
        noteArgs.onRowCommitting?.();
        throw new Error('db write err');
      });
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn(async options => {
          await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
          return { nonce: 'unused' };
        })
      } as never);
      await expect(openEarnPosition(baseArgs())).rejects.toThrow('db write err');

      // Signal aborted while commit lock is held stops at openEarnPosition's post-intent abort check.
      const rejectCommitAbort = new AbortController();
      mockCreateEarnP2IDENote.mockImplementationOnce(async noteArgs => {
        noteArgs.onRowCommitting?.();
        rejectCommitAbort.abort();
        expect(noteArgs.signal?.aborted).toBe(false);
        throw new Error('indexeddb commit aborted');
      });
      mockGetSdk.mockResolvedValueOnce({
        getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
        getIntentQuote: jest.fn().mockResolvedValue(QUOTE),
        solveIntent: jest.fn(async options => {
          await options.createMidenP2IDENote(TEST_MIDEN_USDC.faucetId, '1000000', TEST_ALLOCATOR_ACCOUNT, 5_000, [1n]);
          return { nonce: 'unused' };
        })
      } as never);
      await expect(
        openEarnPosition({
          ...baseArgs(),
          signal: rejectCommitAbort.signal
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
    });
  });
});

function waitForTick() {
  return new Promise(resolve => setTimeout(resolve, 10));
}

describe('quoteEarnDeposit', () => {
  const target = {
    amount: 1_000_000n,
    collateral: TEST_MIDEN_USDC,
    market: TEST_EARN_MARKET,
    outputDecimals: 6,
    evmAddress: SPONSOR,
    senderPublicKey: 'mtst1sender'
  };
  const sdkQuoting = (quote: unknown) => {
    const sdk = {
      getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
      getIntentQuote: jest.fn().mockResolvedValue(quote),
      solveIntent: jest.fn()
    };
    mockGetSdk.mockResolvedValue(sdk as never);
    return sdk;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetBlock.mockResolvedValue(1000);
  });

  it('reads the credit and sets the floor 1% under it, submitting nothing', async () => {
    const sdk = sdkQuoting({ success: true, tokenOut: '991700' });

    await expect(quoteEarnDeposit(target)).resolves.toMatchObject({
      amountAtomic: '1000000',
      collateralFaucetId: TEST_MIDEN_USDC.faucetId,
      marketUid: TEST_EARN_MARKET.marketUid,
      allocatorUrl: TEST_ALLOCATOR_URL,
      outputDecimals: 6,
      expectedAtomic: '991700',
      minimumAtomic: '981783'
    });
    expect(sdk.getTaskData).toHaveBeenCalledWith(
      expect.objectContaining({ intentData: expect.objectContaining({ minTokenOut: '0' }) })
    );
    expect(sdk.solveIntent).not.toHaveBeenCalled();
  });

  it.each([
    ['a failed quote', { success: false, error: 'no route' }],
    ['no credit', { success: true }],
    ['a credit too small to have a floor', { success: true, tokenOut: '1' }],
    ['a decimal credit finer than the token', { success: true, tokenOut: '0.1234567' }]
  ])('is unavailable for %s', async (_label, quote) => {
    sdkQuoting(quote);

    await expect(quoteEarnDeposit(target)).rejects.toThrow('earnDepositQuoteUnavailable');
  });

  it('propagates AbortError and avoids quoting when aborted before, during prepareEarnDeposit, or during getEarnQuote', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(quoteEarnDeposit(target, preAborted.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockGetSdk).not.toHaveBeenCalled();

    const duringPrepare = new AbortController();
    mockGetSdk.mockImplementationOnce(async () => {
      duringPrepare.abort();
      return {
        getTaskData: jest.fn(),
        getIntentQuote: jest.fn(),
        solveIntent: jest.fn()
      } as never;
    });
    await expect(quoteEarnDeposit(target, duringPrepare.signal)).rejects.toMatchObject({ name: 'AbortError' });

    const duringQuote = new AbortController();
    const sdk = {
      getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
      getIntentQuote: jest.fn().mockImplementationOnce(async () => {
        duringQuote.abort();
        throw new Error('socket closed after abort');
      }),
      solveIntent: jest.fn()
    };
    mockGetSdk.mockResolvedValueOnce(sdk as never);
    await expect(quoteEarnDeposit(target, duringQuote.signal)).rejects.toMatchObject({ name: 'AbortError' });

    const directAbort = new AbortController();
    const directAbortSdk = {
      getTaskData: jest.fn().mockResolvedValue({ taskTypeString: 'task', intentData: {} }),
      getIntentQuote: jest.fn().mockRejectedValueOnce(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
      solveIntent: jest.fn()
    };
    mockGetSdk.mockResolvedValueOnce(directAbortSdk as never);
    await expect(quoteEarnDeposit(target, directAbort.signal)).rejects.toThrow('earnDepositQuoteUnavailable');
  });
});
