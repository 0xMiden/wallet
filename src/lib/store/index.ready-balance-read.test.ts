import '../../../test/jest-mocks';

import type { TokenBalanceData } from 'lib/miden/front/balance';
import { __resetSyncFuseStateForTests, noteSyncParked } from 'lib/miden/front/sync-fuse';
import { type WalletAccount, WalletStatus } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import { useWalletStore } from './index';
import { fetchingAddresses } from './utils/fetchBalances';

// The jest webextension mock makes isExtension() true, which skips the Ready-time read;
// this file is about the mobile and desktop path, where that read exists.
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: jest.fn(() => false)
}));

const mockFetchBalances = jest.fn();
jest.mock('./utils/fetchBalances', () => ({
  fetchBalances: (...args: unknown[]) => mockFetchBalances(...args),
  fetchingAddresses: new Set<string>()
}));

// The display faucet setting the action reads before it lands a read: the rows below are its MIDEN rows.
jest.mock('lib/miden/assets/faucet-id-setting', () => ({
  getFaucetIdSetting: jest.fn(async () => 'miden-faucet-id')
}));

jest.mock('lib/intercom/client', () => ({
  createIntercomClient: jest.fn(() => ({ request: jest.fn(), subscribe: jest.fn(() => () => {}) }))
}));

const mockGetWalletStorageFailure = jest.fn();
const mockMarkWalletStorageUnavailable = jest.fn();
jest.mock('lib/miden/storage-health', () => ({
  getWalletStorageFailure: (...args: unknown[]) => mockGetWalletStorageFailure(...args),
  markWalletStorageUnavailable: (...args: unknown[]) => mockMarkWalletStorageUnavailable(...args)
}));

const account: WalletAccount = {
  publicKey: 'pk1',
  name: 'Account 1',
  isPublic: true,
  type: WalletType.OnChain,
  hdIndex: 0,
  authScheme: 'ecdsa'
};
const readyState = {
  status: WalletStatus.Ready,
  accounts: [account],
  currentAccount: account,
  networks: [],
  settings: { contacts: [] },
  ownMnemonic: true
};
const row = {
  tokenId: 'miden-faucet-id',
  tokenSlug: 'MIDEN',
  metadata: {},
  fiatPrice: 1,
  change24h: 0,
  balance: 5
} as TokenBalanceData;
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('the balance read when the wallet becomes Ready', () => {
  let warnSpy: jest.SpyInstance;

  beforeAll(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterAll(() => {
    warnSpy.mockRestore();
  });

  beforeEach(() => {
    mockFetchBalances.mockReset();
    mockGetWalletStorageFailure.mockReset().mockResolvedValue(undefined);
    mockMarkWalletStorageUnavailable.mockReset().mockResolvedValue(undefined);
    fetchingAddresses.clear();
    useWalletStore.setState({
      status: WalletStatus.Locked,
      accounts: [],
      storageUnavailable: undefined,
      storageFailure: undefined,
      balances: {},
      balancesLoading: {},
      balancesLastFetched: {},
      balanceReadFailed: {},
      balanceRefreshFailed: {},
      balanceReadInFlight: {}
    });
  });

  it('is requested on the transition itself, and waits for the lock rather than skipping (#1123)', () => {
    mockFetchBalances.mockResolvedValue([row]);

    useWalletStore.getState().syncFromBackend(readyState as any);

    // Synchronously: the read has to be queued before the sync effect React runs next.
    expect(mockFetchBalances).toHaveBeenCalledTimes(1);
    expect(mockFetchBalances).toHaveBeenCalledWith(
      'pk1',
      expect.anything(),
      expect.objectContaining({ waitForLock: true })
    );
    // Metadata fetched for imported tokens reaches the store, as it does from every other reader.
    expect(mockFetchBalances.mock.calls[0][2].setAssetsMetadata).toBe(useWalletStore.getState().setAssetsMetadata);
  });

  it('stores what it read and marks the address loaded', async () => {
    mockFetchBalances.mockResolvedValue([row]);

    useWalletStore.getState().syncFromBackend(readyState as any);
    await flush();

    const state = useWalletStore.getState();
    expect(state.balances.pk1).toEqual([row]);
    expect(state.balancesLoading.pk1).toBe(false);
    expect(state.balancesLastFetched.pk1).toBeGreaterThan(0);
  });

  it('leaves the address loading when the read fails, so Home never shows the zero placeholder', async () => {
    mockFetchBalances.mockRejectedValue(new Error('evicted'));

    useWalletStore.getState().syncFromBackend(readyState as any);
    await flush();

    expect(useWalletStore.getState().balancesLoading.pk1).toBeUndefined();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
  });

  it('publishes a Ready-time rejection on the shared read state', async () => {
    mockFetchBalances.mockRejectedValue(new Error('evicted'));

    useWalletStore.getState().syncFromBackend(readyState as any);
    await flush();

    const state = useWalletStore.getState();
    expect(state.balanceReadFailed.pk1).toBe(true);
    expect(state.balanceReadInFlight.pk1).toBe(false);
    expect(state.balancesLoading.pk1).toBeUndefined();
    expect(state.balances.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('keeps balances already on screen when a read on a later unlock fails', async () => {
    useWalletStore.setState({
      balances: { pk1: [row] },
      balancesLoading: { pk1: false },
      balancesLastFetched: { pk1: 1 }
    });
    mockFetchBalances.mockRejectedValue(new Error('evicted'));

    useWalletStore.getState().syncFromBackend(readyState as any);
    await flush();

    // Figures are on screen, so this read is a refresh: it must not wait behind writes.
    expect(mockFetchBalances).toHaveBeenCalledWith(
      'pk1',
      expect.anything(),
      expect.objectContaining({ waitForLock: false })
    );
    expect(useWalletStore.getState().balances.pk1).toEqual([row]);
    expect(useWalletStore.getState().balancesLoading.pk1).toBe(false);
  });

  it('holds the address in flight while the read runs, and releases it once the read lands', async () => {
    let land!: (value: TokenBalanceData[]) => void;
    mockFetchBalances.mockReturnValue(new Promise(resolve => (land = resolve)));

    useWalletStore.getState().syncFromBackend(readyState as any);

    // The hook consults this guard, so Home's first read does not queue a second hold (#1123).
    expect(fetchingAddresses.has('pk1')).toBe(true);
    land([row]);
    await flush();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('releases the address when the read fails, so the next poll can retry', async () => {
    mockFetchBalances.mockRejectedValue(new Error('evicted'));

    useWalletStore.getState().syncFromBackend(readyState as any);
    await flush();

    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('does not start a second read for an address already in flight', () => {
    fetchingAddresses.add('pk1');

    useWalletStore.getState().syncFromBackend(readyState as any);

    expect(mockFetchBalances).not.toHaveBeenCalled();
  });

  it('skips the Ready-time read when storage is unavailable', () => {
    mockFetchBalances.mockResolvedValue([row]);

    useWalletStore.getState().syncFromBackend({ ...readyState, storageUnavailable: true } as any);

    expect(mockFetchBalances).not.toHaveBeenCalled();
  });

  it('still queues the Ready-time read synchronously when storageUnavailable is false', () => {
    mockFetchBalances.mockResolvedValue([row]);

    useWalletStore.getState().syncFromBackend({ ...readyState, storageUnavailable: false } as any);

    expect(mockFetchBalances).toHaveBeenCalledTimes(1);
    expect(mockFetchBalances).toHaveBeenCalledWith(
      'pk1',
      expect.anything(),
      expect.objectContaining({ waitForLock: true })
    );
  });
});

describe('the store fetchBalances action', () => {
  beforeEach(() => {
    mockFetchBalances.mockReset();
    mockGetWalletStorageFailure.mockReset().mockResolvedValue(undefined);
    mockMarkWalletStorageUnavailable.mockReset().mockResolvedValue(undefined);
    fetchingAddresses.clear();
    useWalletStore.setState({
      status: WalletStatus.Ready,
      accounts: [account],
      storageUnavailable: undefined,
      storageFailure: undefined,
      balances: {},
      balancesLoading: {},
      balancesLastFetched: {},
      balanceReadFailed: {},
      balanceRefreshFailed: {},
      balanceReadInFlight: {}
    });
    __resetSyncFuseStateForTests();
  });

  it('never marks an address that has balances as loading, so a refresh keeps its rows on screen', async () => {
    useWalletStore.setState({ balances: { pk1: [row] }, balancesLoading: { pk1: false } });
    let land!: (value: TokenBalanceData[]) => void;
    mockFetchBalances.mockReturnValue(new Promise(resolve => (land = resolve)));

    const refresh = useWalletStore.getState().fetchBalances('pk1', {});

    expect(useWalletStore.getState().balancesLoading.pk1).toBe(false);
    expect(mockFetchBalances).toHaveBeenCalledWith(
      'pk1',
      expect.anything(),
      expect.objectContaining({ waitForLock: false })
    );
    land([row]);
    await refresh;
    expect(useWalletStore.getState().balancesLoading.pk1).toBe(false);
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('waits for the lock for an address with no balances, and leaves it loading when that read fails', async () => {
    mockFetchBalances.mockRejectedValue(new Error('evicted'));

    await expect(useWalletStore.getState().fetchBalances('pk1', {})).rejects.toThrow('evicted');

    expect(mockFetchBalances).toHaveBeenCalledWith(
      'pk1',
      expect.anything(),
      expect.objectContaining({ waitForLock: true })
    );
    expect(useWalletStore.getState().balancesLoading.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('leaves an unread address loading when its read is skipped', async () => {
    mockFetchBalances.mockResolvedValue(null);

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(useWalletStore.getState().balancesLoading.pk1).toBeUndefined();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    // A skipped read happens on every refresh tick a sync holds the lock through; if it kept the
    // address, no later read of it would ever start.
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('skips while another reader has the address in flight', async () => {
    fetchingAddresses.add('pk1');

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockFetchBalances).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balancesLoading.pk1).toBeUndefined();
  });

  it('sets balanceRefreshFailed when a refresh rejects with existing balances, and clears it when a read lands', async () => {
    useWalletStore.setState({
      balances: { pk1: [row] },
      balancesLoading: { pk1: false },
      balancesLastFetched: { pk1: 1 }
    });
    mockFetchBalances.mockRejectedValueOnce(new Error('rpc timeout'));

    await expect(useWalletStore.getState().fetchBalances('pk1', {})).rejects.toThrow('rpc timeout');

    let state = useWalletStore.getState();
    expect(state.balances.pk1).toEqual([row]);
    expect(state.balanceRefreshFailed.pk1).toBe(true);
    expect(state.balanceReadFailed.pk1).toBeUndefined();

    mockFetchBalances.mockResolvedValueOnce([{ ...row, balance: 9 }]);
    await useWalletStore.getState().fetchBalances('pk1', {});

    state = useWalletStore.getState();
    expect(state.balanceRefreshFailed.pk1).toBe(false);
    expect(state.balances.pk1?.[0]?.balance).toBe(9);
  });

  it('sets balanceRefreshFailed only when fused (not on busy-lock null) for landed balances', async () => {
    useWalletStore.setState({
      balances: { pk1: [row] },
      balancesLoading: { pk1: false },
      balancesLastFetched: { pk1: 1 }
    });
    mockFetchBalances.mockResolvedValueOnce(null);

    await useWalletStore.getState().fetchBalances('pk1', {});
    expect(useWalletStore.getState().balanceRefreshFailed.pk1).toBeUndefined();

    noteSyncParked('balances');
    mockFetchBalances.mockResolvedValueOnce(null);
    await useWalletStore.getState().fetchBalances('pk1', {});
    expect(useWalletStore.getState().balanceRefreshFailed.pk1).toBe(true);
    expect(useWalletStore.getState().balanceReadFailed.pk1).toBe(false);
  });

  it('returns early without reading when storage is unavailable', async () => {
    useWalletStore.setState({ storageUnavailable: true });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockFetchBalances).not.toHaveBeenCalled();
    expect(fetchingAddresses.has('pk1')).toBe(false);
    expect(useWalletStore.getState().balanceReadInFlight.pk1).toBeUndefined();
  });

  it('marks storage unavailable for a missing nonce when no failure is active', async () => {
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ accountNonce: undefined });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockGetWalletStorageFailure).toHaveBeenCalledTimes(1);
    expect(mockMarkWalletStorageUnavailable).toHaveBeenCalledWith('balance_snapshot_missing_nonce');
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('does not overwrite an active storage failure when the snapshot nonce is missing', async () => {
    mockGetWalletStorageFailure.mockResolvedValueOnce('existing-failure-id');
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ accountNonce: undefined });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockMarkWalletStorageUnavailable).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('fails closed without marking storage unavailable when checking failure status rejects', async () => {
    mockGetWalletStorageFailure.mockRejectedValueOnce(new Error('storage read failed'));
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ accountNonce: undefined });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockMarkWalletStorageUnavailable).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(useWalletStore.getState().balanceReadFailed.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('does not mark storage unavailable when storage becomes unavailable mid-flight on a missing nonce', async () => {
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ accountNonce: undefined });
      useWalletStore.setState({ storageUnavailable: true });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockMarkWalletStorageUnavailable).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('does not mark storage unavailable when storage becomes unavailable while checking failure status', async () => {
    mockGetWalletStorageFailure.mockImplementationOnce(async () => {
      useWalletStore.setState({ storageUnavailable: true });
      return undefined;
    });
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ accountNonce: undefined });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockMarkWalletStorageUnavailable).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('does not land balances when storage becomes unavailable while a valid read is in flight', async () => {
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ accountNonce: '1' });
      useWalletStore.setState({ storageUnavailable: true });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockMarkWalletStorageUnavailable).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(useWalletStore.getState().balanceReadFailed.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });
});
