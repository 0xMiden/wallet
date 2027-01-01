import { EpochIntentSDK } from '@epoch-protocol/epoch-intents-sdk';

import { findRelaySource, relayServesChain } from 'lib/evm-relay/source';
import { CHAIN } from 'lib/evm-relay/testing';
import { initBridgeConfig } from 'lib/remote-config/runtime';
import type { RelayChainConfig } from 'lib/remote-config/schema';
import { getEpochAllocatorUrl, getRelayChain } from 'lib/remote-config/values';

import { buildEpochWalletClient, getEvmConnection } from './client';
import { ensureEpochSmartAccount, getEpochReadOnlySdk, getEpochSdk, getEpochSigningSdk, resetEpochSdk } from './sdk';
import { TEST_ALLOCATOR_URL } from './testing/bridge-config';

const mockGetWalletGaslessStatus = jest.fn();
const mockConvertToSmartAccount = jest.fn();

jest.mock('@epoch-protocol/epoch-intents-sdk', () => ({
  MIDEN_VIRTUAL_CHAIN_ID: 999999999,
  EpochIntentSDK: jest.fn(() => ({
    getWalletGaslessStatus: (...args: unknown[]) => mockGetWalletGaslessStatus(...args),
    convertToSmartAccount: (...args: unknown[]) => mockConvertToSmartAccount(...args)
  }))
}));
jest.mock('lib/remote-config/runtime', () => ({ initBridgeConfig: jest.fn(() => Promise.resolve()) }));
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual<typeof import('./testing/bridge-config')>('./testing/bridge-config').remoteConfigValuesMock(),
  getRelayChain: jest.fn(() => null)
}));
jest.mock('lib/evm-relay/source', () => ({
  findRelaySource: jest.fn(() => null),
  relayServesChain: jest.fn(() => true)
}));

jest.mock('@reown/appkit/react', () => ({ useAppKitAccount: jest.fn() }));
jest.mock('./client', () => ({
  buildEpochReadOnlyWalletClient: jest.fn(),
  buildEpochWalletClient: jest.fn(),
  epochChain: (chainId = 11155111) => ({ id: chainId }),
  getEvmConnection: jest.fn()
}));
jest.mock('./evm-account', () => ({ buildVaultEvmWalletClient: jest.fn(() => ({})) }));

const EVM_ADDRESS = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

describe('ensureEpochSmartAccount', () => {
  beforeEach(() => {
    resetEpochSdk();
    mockGetWalletGaslessStatus.mockReset();
    mockConvertToSmartAccount.mockReset();
  });

  it('uses the supplied guarded SDK for smart-account setup', async () => {
    const guarded = {
      getWalletGaslessStatus: jest
        .fn()
        .mockResolvedValueOnce({ delegation: 'none' })
        .mockResolvedValueOnce({ delegation: 'epoch' }),
      convertToSmartAccount: jest.fn().mockRejectedValueOnce(new Error('earnWithdrawRefresh'))
    };
    await expect(
      ensureEpochSmartAccount('miden-account', EVM_ADDRESS, guarded as unknown as EpochIntentSDK)
    ).rejects.toThrow('earnWithdrawRefresh');
    expect(guarded.convertToSmartAccount).toHaveBeenCalledTimes(1);
    expect(mockConvertToSmartAccount).not.toHaveBeenCalled();
  });

  it('is idempotent when the Epoch delegation is already active', async () => {
    mockGetWalletGaslessStatus.mockResolvedValue({ delegation: 'epoch', canRelayDeposit: false });

    await expect(ensureEpochSmartAccount('miden-account', EVM_ADDRESS)).resolves.toBeDefined();
    expect(mockConvertToSmartAccount).not.toHaveBeenCalled();
  });

  it('converts an undelegated account and verifies the resulting delegation', async () => {
    mockGetWalletGaslessStatus
      .mockResolvedValueOnce({ delegation: 'none', canRelayDeposit: false })
      .mockResolvedValueOnce({ delegation: 'epoch', canRelayDeposit: true });
    mockConvertToSmartAccount.mockResolvedValue({ ok: true, delegation: 'epoch' });

    await expect(ensureEpochSmartAccount('miden-account', EVM_ADDRESS)).resolves.toBeDefined();
    expect(mockConvertToSmartAccount).toHaveBeenCalledWith({ chainId: 11155111 });
  });

  it('rejects a delegation owned by another smart-account implementation', async () => {
    mockGetWalletGaslessStatus.mockResolvedValue({ delegation: 'other', canRelayDeposit: false });

    await expect(ensureEpochSmartAccount('miden-account', EVM_ADDRESS)).rejects.toThrow(
      'unsupported smart-account implementation'
    );
  });

  it('surfaces a failed relay setup', async () => {
    mockGetWalletGaslessStatus.mockResolvedValue({ delegation: 'none', canRelayDeposit: false });
    mockConvertToSmartAccount.mockResolvedValue({ ok: false, reason: 'relay unavailable' });

    await expect(ensureEpochSmartAccount('miden-account', EVM_ADDRESS)).rejects.toThrow('relay unavailable');
  });

  describe('after the relay accepted the setup', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('waits until the delegation lands on chain (#2117)', async () => {
      // The relay accepted the setup; the chain shows it two reads later, one of which fails.
      mockGetWalletGaslessStatus
        .mockResolvedValueOnce({ delegation: 'none', canRelayDeposit: false })
        .mockResolvedValueOnce({ delegation: 'none', canRelayDeposit: false })
        .mockRejectedValueOnce(new Error('rpc flake'))
        .mockResolvedValueOnce({ delegation: 'epoch', canRelayDeposit: true });
      mockConvertToSmartAccount.mockResolvedValue({ ok: true, delegation: 'epoch' });
      let settled = false;
      const ensuring = ensureEpochSmartAccount('miden-account', EVM_ADDRESS).finally(() => {
        settled = true;
      });

      await jest.advanceTimersByTimeAsync(2_000);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(2_000);
      await expect(ensuring).resolves.toBeDefined();
      expect(mockGetWalletGaslessStatus).toHaveBeenCalledTimes(4);
    });

    it('rejects when the delegation has not landed after 60 s', async () => {
      mockGetWalletGaslessStatus.mockResolvedValue({ delegation: 'none', canRelayDeposit: false });
      mockConvertToSmartAccount.mockResolvedValue({ ok: true, delegation: 'epoch' });
      const failure = ensureEpochSmartAccount('miden-account', EVM_ADDRESS).catch((error: Error) => error.message);

      await jest.advanceTimersByTimeAsync(60_000);
      expect(await failure).toBe('Epoch smart-account setup completed but the delegation is not active.');
    });

    it('rejects at once when another implementation takes the delegation meanwhile', async () => {
      mockGetWalletGaslessStatus
        .mockResolvedValueOnce({ delegation: 'none', canRelayDeposit: false })
        .mockResolvedValueOnce({ delegation: 'other', canRelayDeposit: false });
      mockConvertToSmartAccount.mockResolvedValue({ ok: true, delegation: 'epoch' });

      await expect(ensureEpochSmartAccount('miden-account', EVM_ADDRESS)).rejects.toThrow(
        'unsupported smart-account implementation'
      );
    });
  });
});

describe('the configured allocator', () => {
  beforeEach(() => {
    resetEpochSdk();
    jest.mocked(EpochIntentSDK).mockClear();
    jest.mocked(getEpochAllocatorUrl).mockReturnValue(TEST_ALLOCATOR_URL);
  });

  const allocators = () => jest.mocked(EpochIntentSDK).mock.calls.map(([config]) => config.apiBaseUrl);

  it('builds an SDK against the allocator the config names, and reuses it while that stays', async () => {
    const first = await getEpochReadOnlySdk(EVM_ADDRESS);
    expect(await getEpochReadOnlySdk(EVM_ADDRESS)).toBe(first);
    expect(allocators()).toEqual([TEST_ALLOCATOR_URL]);
  });

  it('rebuilds the SDK against the new host once the config moves the allocator', async () => {
    const first = await getEpochReadOnlySdk(EVM_ADDRESS);
    jest.mocked(getEpochAllocatorUrl).mockReturnValue('https://moved.test');
    expect(await getEpochReadOnlySdk(EVM_ADDRESS)).not.toBe(first);
    expect(allocators()).toEqual([TEST_ALLOCATOR_URL, 'https://moved.test']);
  });

  it.each([
    ['the read-only SDK', () => getEpochReadOnlySdk(EVM_ADDRESS)],
    ['the signing SDK', () => getEpochSigningSdk('miden-account', EVM_ADDRESS)],
    ['the connected-wallet SDK', () => getEpochSdk()]
  ])('builds %s against the allocator only once this realm has hydrated the bridge config', async (_label, build) => {
    jest.mocked(getEvmConnection).mockResolvedValue({ address: EVM_ADDRESS, chainId: 11155111, isNative: false });
    let hydrated: () => void = () => undefined;
    jest.mocked(initBridgeConfig).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          hydrated = () =>
            resolve({ network: 'testnet', status: 'ready', config: null, derived: null, lastFetch: null });
        })
    );
    jest.mocked(getEpochAllocatorUrl).mockClear();
    const built = build();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(getEpochAllocatorUrl).not.toHaveBeenCalled();
    hydrated();
    await expect(built).resolves.toBeDefined();
    expect(allocators()).toEqual([TEST_ALLOCATOR_URL]);
  });

  it('builds nothing while the config names no allocator', async () => {
    jest.mocked(getEpochAllocatorUrl).mockImplementation(() => {
      throw new Error('no allocator');
    });
    await expect(getEpochReadOnlySdk(EVM_ADDRESS)).rejects.toThrow('no allocator');
    await expect(ensureEpochSmartAccount('miden-account', EVM_ADDRESS)).rejects.toThrow('no allocator');
    expect(EpochIntentSDK).not.toHaveBeenCalled();
  });
});

describe('the SDK bound to an expected account', () => {
  const OTHER_ADDRESS = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

  beforeEach(() => {
    resetEpochSdk();
    jest.mocked(EpochIntentSDK).mockClear();
    jest.mocked(buildEpochWalletClient).mockClear();
    jest.mocked(getEpochAllocatorUrl).mockReset();
    jest.mocked(getEpochAllocatorUrl).mockReturnValue(TEST_ALLOCATOR_URL);
  });

  it('gives nothing and builds nothing when another account is connected', async () => {
    jest.mocked(getEvmConnection).mockResolvedValue({ address: OTHER_ADDRESS, chainId: 11155111, isNative: false });

    await expect(getEpochSdk({ account: EVM_ADDRESS })).resolves.toBeNull();

    expect(buildEpochWalletClient).not.toHaveBeenCalled();
    expect(EpochIntentSDK).not.toHaveBeenCalled();
  });

  it('leaves the cache alone when it refuses', async () => {
    jest.mocked(getEvmConnection).mockResolvedValue({ address: EVM_ADDRESS, chainId: 11155111, isNative: false });
    const cached = await getEpochSdk();
    jest.mocked(getEvmConnection).mockResolvedValue({ address: OTHER_ADDRESS, chainId: 11155111, isNative: false });
    await expect(getEpochSdk({ account: EVM_ADDRESS })).resolves.toBeNull();

    jest.mocked(getEvmConnection).mockResolvedValue({ address: EVM_ADDRESS, chainId: 11155111, isNative: false });
    expect(await getEpochSdk()).toBe(cached);
    expect(EpochIntentSDK).toHaveBeenCalledTimes(1);
  });

  it('builds a fresh SDK for each scoped native expiry observer and preserves the ordinary cache', async () => {
    jest.mocked(getEvmConnection).mockResolvedValue({ address: EVM_ADDRESS, chainId: 11155111, isNative: true });
    const cached = await getEpochSdk();
    const onNativeSendFailure = jest.fn();
    const nextObserver = jest.fn();
    const options = { chainId: 11155111, onNativeSendFailure };

    const scoped = await getEpochSdk(options);
    const nextOptions = { ...options, onNativeSendFailure: nextObserver };
    const nextScoped = await getEpochSdk(nextOptions);

    expect(scoped).not.toBe(cached);
    expect(nextScoped).not.toBe(scoped);
    expect(await getEpochSdk()).toBe(cached);
    expect(buildEpochWalletClient).toHaveBeenCalledTimes(3);
    expect(buildEpochWalletClient).toHaveBeenNthCalledWith(
      2,
      EVM_ADDRESS,
      expect.objectContaining({ onNativeSendFailure })
    );
    expect(buildEpochWalletClient).toHaveBeenNthCalledWith(
      3,
      EVM_ADDRESS,
      expect.objectContaining({ onNativeSendFailure: nextObserver })
    );
  });

  it('builds for the given account when the connected one differs only in letter case', async () => {
    jest.mocked(getEvmConnection).mockResolvedValue({
      address: EVM_ADDRESS.toLowerCase(),
      chainId: 11155111,
      isNative: false
    });

    await expect(getEpochSdk({ account: EVM_ADDRESS })).resolves.toBeDefined();

    expect(buildEpochWalletClient).toHaveBeenCalledTimes(1);
    expect(buildEpochWalletClient).toHaveBeenCalledWith(EVM_ADDRESS, expect.anything());
  });
});

describe('the SDK of a relay source', () => {
  const RELAY = '0x00000000000000000000000000000000000000aa';
  // A new object for each call, as the real `getRelayChain` gives: the SDK cache compares the relay entry by value.
  const relayChain = (): RelayChainConfig => ({ ...CHAIN, key: 'sepolia', chainId: 11155111 });

  beforeEach(() => {
    resetEpochSdk();
    jest.mocked(EpochIntentSDK).mockClear();
    jest.mocked(buildEpochWalletClient).mockClear();
    jest.mocked(getEvmConnection).mockReset();
    jest.mocked(getEpochAllocatorUrl).mockReturnValue(TEST_ALLOCATOR_URL);
    jest.mocked(findRelaySource).mockReturnValue({ accountPublicKey: 'miden-account', address: RELAY });
    jest.mocked(relayServesChain).mockReturnValue(true);
    jest.mocked(getRelayChain).mockReturnValue(relayChain());
  });
  afterAll(() => {
    jest.mocked(findRelaySource).mockReturnValue(null);
    jest.mocked(getRelayChain).mockReturnValue(null);
  });

  it('builds with no wallet connection, on the source chain, and caches it under its own key', async () => {
    const chain = relayChain();
    jest.mocked(getRelayChain).mockReturnValue(chain);

    const sdk = await getEpochSdk({ account: RELAY, chainId: 11155111 });

    expect(sdk).not.toBeNull();
    expect(getEvmConnection).not.toHaveBeenCalled();
    expect(buildEpochWalletClient).toHaveBeenCalledWith(RELAY, { chainOverride: 11155111 });
    expect(await getEpochSdk({ account: RELAY, chainId: 11155111 })).toBe(sdk);
    expect(EpochIntentSDK).toHaveBeenCalledTimes(1);
  });

  it('builds an SDK with relay hooks for the call, and keeps it out of the cache', async () => {
    const cached = await getEpochSdk({ account: RELAY, chainId: 11155111 });
    const feeFor = jest.fn();

    const withHooks = await getEpochSdk({ account: RELAY, chainId: 11155111, relayHooks: { feeFor } });

    expect(withHooks).not.toBe(cached);
    expect(buildEpochWalletClient).toHaveBeenLastCalledWith(RELAY, {
      chainOverride: 11155111,
      relayHooks: { feeFor }
    });
    expect(await getEpochSdk({ account: RELAY, chainId: 11155111 })).toBe(cached);
  });

  it('reuses the SDK for an equal relay entry that the config gives as a new object on each read', async () => {
    jest.mocked(getRelayChain).mockImplementation(() => relayChain());

    const first = await getEpochSdk({ account: RELAY, chainId: 11155111 });

    expect(await getEpochSdk({ account: RELAY, chainId: 11155111 })).toBe(first);
    expect(EpochIntentSDK).toHaveBeenCalledTimes(1);
  });

  it('builds again for another allocator, chain or relay entry of the config', async () => {
    const first = await getEpochSdk({ account: RELAY, chainId: 11155111 });
    const otherAllocator = await getEpochSdk({ account: RELAY, chainId: 11155111, allocatorUrl: 'https://moved.test' });
    expect(otherAllocator).not.toBe(first);
    const afterAllocator = await getEpochSdk({ account: RELAY, chainId: 11155111 });
    jest
      .mocked(getRelayChain)
      .mockReturnValue({ ...relayChain(), executor: '0x00000000000000000000000000000000000000ee' });
    const otherExecutor = await getEpochSdk({ account: RELAY, chainId: 11155111 });
    expect(otherExecutor).not.toBe(afterAllocator);
    jest.mocked(getRelayChain).mockReturnValue({ ...relayChain(), maxFeeMicroUsd: 1 });
    expect(await getEpochSdk({ account: RELAY, chainId: 11155111 })).not.toBe(otherExecutor);
    expect(EpochIntentSDK).toHaveBeenCalledTimes(5);
  });

  it('gives nothing when the relay does not serve the chain', async () => {
    jest.mocked(relayServesChain).mockReturnValue(false);
    await expect(getEpochSdk({ account: RELAY, chainId: 8453 })).resolves.toBeNull();

    jest.mocked(relayServesChain).mockReturnValue(true);
    jest.mocked(getRelayChain).mockReturnValue(null);
    await expect(getEpochSdk({ account: RELAY, chainId: 8453 })).resolves.toBeNull();
    expect(EpochIntentSDK).not.toHaveBeenCalled();
  });

  it('keeps the connected-wallet rules for an address that is not a relay source, and for a Miden flow', async () => {
    jest.mocked(findRelaySource).mockReturnValue(null);
    jest.mocked(getEvmConnection).mockResolvedValue({ isNative: false });
    await expect(getEpochSdk({ account: RELAY })).resolves.toBeNull();

    jest.mocked(findRelaySource).mockReturnValue({ accountPublicKey: 'miden-account', address: RELAY });
    await expect(getEpochSdk({ account: RELAY, forMidenFlow: true })).resolves.toBeNull();
    expect(getEvmConnection).toHaveBeenCalledTimes(2);
  });

  it('returns null without reading an external wallet when relayHooks is set and the relay source is gone', async () => {
    jest.mocked(findRelaySource).mockReturnValue(null);
    await expect(getEpochSdk({ account: RELAY, chainId: 11155111, relayHooks: {} })).resolves.toBeNull();
    expect(getEvmConnection).not.toHaveBeenCalled();
    expect(buildEpochWalletClient).not.toHaveBeenCalled();
  });

  it('is forgotten on reset', async () => {
    const first = await getEpochSdk({ account: RELAY, chainId: 11155111 });
    resetEpochSdk();
    expect(await getEpochSdk({ account: RELAY, chainId: 11155111 })).not.toBe(first);
  });
});
