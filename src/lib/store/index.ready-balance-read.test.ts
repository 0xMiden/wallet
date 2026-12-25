import '../../../test/jest-mocks';

import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import type { TokenBalanceData } from 'lib/miden/front/balance';
import { __resetSyncFuseStateForTests, noteSyncParked } from 'lib/miden/front/sync-fuse';
import type { MidenState } from 'lib/miden/types';
import { isExtension } from 'lib/platform';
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

let mockRpcUrl = 'https://rpc.example';
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: jest.fn(() => 'testnet'),
  getEffectiveRpcUrl: jest.fn(() => mockRpcUrl)
}));

const mockMarkWalletStorageUnavailableIfUnset = jest.fn();
jest.mock('lib/miden/storage-health', () => ({
  markWalletStorageUnavailableIfUnset: (...args: unknown[]) => mockMarkWalletStorageUnavailableIfUnset(...args)
}));

const account: WalletAccount = {
  publicKey: 'pk1',
  name: 'Account 1',
  isPublic: true,
  type: WalletType.OnChain,
  hdIndex: 0,
  authScheme: 'ecdsa'
};
const readyState: MidenState = {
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
    mockRpcUrl = 'https://rpc.example';
    mockMarkWalletStorageUnavailableIfUnset.mockReset().mockResolvedValue('marked');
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
    const originalFetchBalances = useWalletStore.getState().fetchBalances;
    const storeFetchSpy = jest.fn(async () => {});
    useWalletStore.setState({ fetchBalances: storeFetchSpy });

    try {
      useWalletStore.getState().syncFromBackend({ ...readyState, storageUnavailable: true });

      expect(storeFetchSpy).not.toHaveBeenCalled();
      expect(mockFetchBalances).not.toHaveBeenCalled();
    } finally {
      useWalletStore.setState({ fetchBalances: originalFetchBalances });
    }
  });

  it('still queues the Ready-time read synchronously when storageUnavailable is false', () => {
    mockFetchBalances.mockResolvedValue([row]);

    useWalletStore.getState().syncFromBackend({ ...readyState, storageUnavailable: false });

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
    mockRpcUrl = 'https://rpc.example';
    mockMarkWalletStorageUnavailableIfUnset.mockReset().mockResolvedValue('marked');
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

  it('marks storage unavailable conditionally for a missing nonce when eligible', async () => {
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ network: 'testnet', accountNonce: undefined });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockMarkWalletStorageUnavailableIfUnset).toHaveBeenCalledTimes(1);
    expect(mockMarkWalletStorageUnavailableIfUnset).toHaveBeenCalledWith(
      'balance_snapshot_missing_nonce',
      expect.any(Function)
    );
    const shouldProceed = mockMarkWalletStorageUnavailableIfUnset.mock.calls[0][1] as () => boolean;
    expect(shouldProceed()).toBe(true);
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('does not land balances when an existing storage failure is preserved', async () => {
    mockMarkWalletStorageUnavailableIfUnset.mockResolvedValueOnce('existing');
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ network: 'testnet', accountNonce: undefined });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(useWalletStore.getState().storageUnavailable).toBeUndefined();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('sets storageUnavailable without overwriting storageFailure when the marker is unreadable', async () => {
    mockMarkWalletStorageUnavailableIfUnset.mockResolvedValueOnce('unreadable');
    useWalletStore.setState({ storageFailure: 'prior-label' });
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ network: 'testnet', accountNonce: undefined });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(useWalletStore.getState().storageUnavailable).toBe(true);
    expect(useWalletStore.getState().storageFailure).toBe('prior-label');
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(useWalletStore.getState().balanceReadFailed.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('drops missing-nonce reads before entering storage-health when storageUnavailable flips mid-flight', async () => {
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ network: 'testnet', accountNonce: undefined });
      useWalletStore.setState({ storageUnavailable: true });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockMarkWalletStorageUnavailableIfUnset).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(useWalletStore.getState().balanceReadFailed.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('re-checks storageUnavailable, network, Ready status, and account membership inside shouldProceed', async () => {
    const checkWith = async (mutate: () => void) => {
      useWalletStore.setState({
        status: WalletStatus.Ready,
        accounts: [account],
        storageUnavailable: false,
        balances: {},
        balancesLoading: {}
      });
      mockRpcUrl = 'https://rpc.example';
      mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
        options.onSnapshot({ network: 'testnet', accountNonce: undefined });
        return [row];
      });
      mockMarkWalletStorageUnavailableIfUnset.mockImplementationOnce(async (_reason, shouldProceed) => {
        expect(shouldProceed()).toBe(true);
        mutate();
        expect(shouldProceed()).toBe(false);
        return 'aborted';
      });
      await useWalletStore.getState().fetchBalances('pk1', {});
      expect(useWalletStore.getState().balances.pk1).toBeUndefined();
      expect(fetchingAddresses.has('pk1')).toBe(false);
    };

    await checkWith(() => useWalletStore.setState({ storageUnavailable: true }));
    await checkWith(() => {
      mockRpcUrl = 'https://other-rpc.example';
    });
    await checkWith(() => useWalletStore.setState({ status: WalletStatus.Locked }));
    await checkWith(() => useWalletStore.setState({ status: WalletStatus.Ready, accounts: [] }));
    expect(mockMarkWalletStorageUnavailableIfUnset).toHaveBeenCalledTimes(4);
  });

  it('drops missing-nonce reads without landing balances when wallet leaves Ready mid-flight', async () => {
    const prior = { ...row, balance: 7 };
    useWalletStore.setState({ balances: { pk1: [prior] }, balancesLoading: {} });
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ network: 'testnet', accountNonce: undefined });
      useWalletStore.setState({ status: WalletStatus.Locked });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockMarkWalletStorageUnavailableIfUnset).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balances.pk1).toEqual([prior]);
    expect(useWalletStore.getState().balancesLoading.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('invalidates in-flight reads across a storageUnavailable false -> true -> false recovery cycle', async () => {
    // Valid read that resumes after recovery must not land stale pre-recovery balances.
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      useWalletStore.setState({ storageUnavailable: true });
      useWalletStore.setState({ storageUnavailable: false });
      expect(options.isCurrent()).toBe(false);
      return [row];
    });
    await useWalletStore.getState().fetchBalances('pk1', {});
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);

    // Missing-nonce read that resumes after recovery must not re-mark recovered storage.
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ network: 'testnet', accountNonce: undefined });
      useWalletStore.setState({ storageUnavailable: true });
      useWalletStore.setState({ storageUnavailable: false });
      return [row];
    });
    await useWalletStore.getState().fetchBalances('pk1', {});
    expect(mockMarkWalletStorageUnavailableIfUnset).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();

    // An old-epoch unreadable outcome must not re-flip a freshly recovered store.
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ network: 'testnet', accountNonce: undefined });
      return [row];
    });
    mockMarkWalletStorageUnavailableIfUnset.mockImplementationOnce(async () => {
      useWalletStore.setState({ storageUnavailable: true });
      useWalletStore.setState({ storageUnavailable: false });
      return 'unreadable';
    });
    await useWalletStore.getState().fetchBalances('pk1', {});
    expect(useWalletStore.getState().storageUnavailable).toBe(false);

    // Changing storageFailure id while a read is in flight also invalidates its epoch.
    useWalletStore.setState({ storageUnavailable: false, storageFailure: 'failure-1' });
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      expect(options.isCurrent()).toBe(true);
      useWalletStore.setState({ storageFailure: 'failure-2' });
      expect(options.isCurrent()).toBe(false);
      return [row];
    });
    await useWalletStore.getState().fetchBalances('pk1', {});
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
  });

  it('drops changed snapshots before missing-nonce marking or landing balances', async () => {
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ network: 'changed', accountNonce: undefined });
      return [row];
    });
    await useWalletStore.getState().fetchBalances('pk1', {});
    expect(mockMarkWalletStorageUnavailableIfUnset).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();

    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ network: 'changed', accountNonce: '1' });
      return [row];
    });
    await useWalletStore.getState().fetchBalances('pk1', {});
    expect(mockMarkWalletStorageUnavailableIfUnset).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
  });

  it('does not land balances when storage becomes unavailable while a valid read is in flight', async () => {
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      options.onSnapshot({ network: 'testnet', accountNonce: '1' });
      useWalletStore.setState({ storageUnavailable: true });
      return [row];
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(mockMarkWalletStorageUnavailableIfUnset).not.toHaveBeenCalled();
    expect(useWalletStore.getState().balances.pk1).toBeUndefined();
    expect(useWalletStore.getState().balanceReadFailed.pk1).toBeUndefined();
    expect(fetchingAddresses.has('pk1')).toBe(false);
  });

  it('passes isCurrent reflecting storageUnavailable and suppresses failure flags when unavailable mid-flight', async () => {
    mockFetchBalances.mockImplementationOnce(async (_address, _metadatas, options) => {
      expect(options.isCurrent()).toBe(true);
      useWalletStore.setState({ storageUnavailable: true });
      expect(options.isCurrent()).toBe(false);
      throw new Error('quota');
    });

    await useWalletStore.getState().fetchBalances('pk1', {});

    expect(useWalletStore.getState().balanceReadFailed.pk1).toBeUndefined();
    expect(useWalletStore.getState().balanceRefreshFailed.pk1).toBeUndefined();
    expect(useWalletStore.getState().balanceReadInFlight.pk1).toBe(false);
    expect(fetchingAddresses.has('pk1')).toBe(false);

    useWalletStore.setState({
      storageUnavailable: false,
      balances: { pk1: [row] },
      balancesLoading: { pk1: false }
    });
    mockFetchBalances.mockImplementationOnce(async () => {
      useWalletStore.setState({ storageUnavailable: true });
      throw new Error('quota');
    });

    await useWalletStore.getState().fetchBalances('pk1', {});
    expect(useWalletStore.getState().balanceRefreshFailed.pk1).toBeUndefined();
    expect(useWalletStore.getState().balanceReadInFlight.pk1).toBe(false);

    useWalletStore.setState({ storageUnavailable: false });
    noteSyncParked('balances');
    mockFetchBalances.mockImplementationOnce(async () => {
      useWalletStore.setState({ storageUnavailable: true });
      return null;
    });

    await useWalletStore.getState().fetchBalances('pk1', {});
    expect(useWalletStore.getState().balanceReadFailed.pk1).toBeUndefined();
    expect(useWalletStore.getState().balanceRefreshFailed.pk1).toBeUndefined();
    expect(useWalletStore.getState().balanceReadInFlight.pk1).toBe(false);
  });
});

describe('post-transaction balance refresh (#2518)', () => {
  beforeEach(() => {
    mockFetchBalances.mockReset();
    jest.mocked(isExtension).mockReturnValue(false);
    fetchingAddresses.clear();
    useWalletStore.setState({
      status: WalletStatus.Ready,
      accounts: [account],
      currentAccount: account,
      storageUnavailable: undefined,
      storageFailure: undefined,
      balances: { pk1: [row] },
      balancesLoading: { pk1: false },
      balancesLastFetched: { pk1: Date.now() },
      balanceReadFailed: {},
      balanceRefreshFailed: {},
      balanceReadInFlight: {}
    });
  });

  it('requests a lock-waiting balance read when a transaction completes even with cached balances on screen', async () => {
    const updatedRow = { ...row, balance: 1.71 } as TokenBalanceData;
    mockFetchBalances.mockResolvedValueOnce([updatedRow]);

    signalTransactionCompleted();
    await flush();

    expect(mockFetchBalances).toHaveBeenCalledTimes(1);
    expect(mockFetchBalances).toHaveBeenCalledWith(
      'pk1',
      expect.anything(),
      expect.objectContaining({ waitForLock: true })
    );
    expect(useWalletStore.getState().balances.pk1?.[0]?.balance).toBe(1.71);
  });

  it('queues a lock-waiting follow-up read when a transaction completes while a non-blocking poll is in flight', async () => {
    let resolveInFlight!: (value: TokenBalanceData[] | null) => void;
    const inFlightRead = new Promise<TokenBalanceData[] | null>(resolve => {
      resolveInFlight = resolve;
    });
    const updatedRow = { ...row, balance: 1.71 } as TokenBalanceData;

    mockFetchBalances.mockReturnValueOnce(inFlightRead).mockResolvedValueOnce([updatedRow]);

    const pollPromise = useWalletStore.getState().fetchBalances('pk1', {});
    expect(mockFetchBalances).toHaveBeenCalledTimes(1);
    expect(mockFetchBalances).toHaveBeenNthCalledWith(
      1,
      'pk1',
      expect.anything(),
      expect.objectContaining({ waitForLock: false })
    );

    // Transaction finishes while the non-blocking poll is still running.
    signalTransactionCompleted();
    expect(mockFetchBalances).toHaveBeenCalledTimes(1);

    // The poll skips because the WASM lock was busy; the queued lock-waiting read must follow immediately.
    resolveInFlight(null);
    await pollPromise;
    await flush();

    expect(mockFetchBalances).toHaveBeenCalledTimes(2);
    expect(mockFetchBalances).toHaveBeenNthCalledWith(
      2,
      'pk1',
      expect.anything(),
      expect.objectContaining({ waitForLock: true })
    );
    expect(useWalletStore.getState().balances.pk1?.[0]?.balance).toBe(1.71);
  });

  it('skips post-transaction refresh on extension, when locked, or when storage is unavailable', async () => {
    jest.mocked(isExtension).mockReturnValue(true);
    signalTransactionCompleted();
    await flush();
    expect(mockFetchBalances).not.toHaveBeenCalled();

    jest.mocked(isExtension).mockReturnValue(false);
    useWalletStore.setState({ status: WalletStatus.Locked });
    signalTransactionCompleted();
    await flush();
    expect(mockFetchBalances).not.toHaveBeenCalled();

    useWalletStore.setState({ status: WalletStatus.Ready, storageUnavailable: true });
    signalTransactionCompleted();
    await flush();
    expect(mockFetchBalances).not.toHaveBeenCalled();
  });
});
