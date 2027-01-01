import '../../../test/jest-mocks';

import axios from 'axios';

import {
  publishMockBridgeSnapshot,
  TEST_BRIDGE_CONFIG_SNAPSHOT,
  TEST_MIDEN_USDC_FAUCET
} from 'lib/epoch/testing/bridge-config';
import type * as FaucetIdSettingModule from 'lib/miden/assets/faucet-id-setting';
import { readBalanceSnapshot, tagBalanceSnapshot } from 'lib/miden/balance-snapshot';
import type { TokenBalanceData } from 'lib/miden/front/balance';
import { DEFAULT_TOKEN_METADATA } from 'lib/miden/metadata/defaults';
import { getNativeDisplayMetadataSync } from 'lib/miden/metadata/native';
import { TEST_SWAP_TOKENS, TEST_TOKEN_IETH } from 'lib/miden/swap/testing/registry';
import { _setSwapTokensForTest } from 'lib/miden/swap/tokens';
import { MidenMessageType } from 'lib/miden/types';
import type * as EffectiveEndpointsModule from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { CARD_COLOR_STORAGE_KEY, NOMINAL_UNQUOTED_PRICE_STORAGE_KEY } from 'lib/settings/constants';
import { setNominalUnquotedPriceSetting } from 'lib/settings/nominal-price';
import { type RelaySignRequest, WalletMessageType, WalletStatus } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import {
  useWalletStore,
  selectIsReady,
  selectIsLocked,
  selectIsIdle,
  getIntercom,
  reloadEndpointOverridesInSW,
  __resetFaucetAssetsMetadataForTest,
  faucetMetadataOf
} from './index';
import { fetchingAddresses } from './utils/fetchBalances';
import type * as FetchBalancesModule from './utils/fetchBalances';

// The testnet document's swap registry (IETH priced at ETH), in place of the one the wallet used to compile in.
beforeAll(() => _setSwapTokensForTest(TEST_SWAP_TOKENS));
afterAll(() => _setSwapTokensForTest(undefined));

// A balance read a case holds open. Every other case reads through the real module, which is
// reached lazily: the module is part of an import cycle, so its exports are not ready at mock time.
// A held read reports the display faucet setting when it starts, as the reader does.
let mockHeldBalanceRead: ((options?: FetchBalancesModule.FetchBalancesOptions) => Promise<unknown>) | null = null;
jest.mock('./utils/fetchBalances', () => {
  const actual = jest.requireActual<typeof FetchBalancesModule>('./utils/fetchBalances');
  return {
    get fetchingAddresses() {
      return actual.fetchingAddresses;
    },
    fetchBalances: (...args: Parameters<typeof actual.fetchBalances>) => {
      if (!mockHeldBalanceRead) return actual.fetchBalances(...args);
      args[2]?.onDisplayFaucetId?.(mockFaucetIdSetting ?? null);
      return mockHeldBalanceRead(args[2]);
    }
  };
});

let mockFaucetIdSetting: string | null | undefined;
jest.mock('lib/miden/assets/faucet-id-setting', () => {
  const actual = jest.requireActual<typeof FaucetIdSettingModule>('lib/miden/assets/faucet-id-setting');
  return {
    getFaucetIdSetting: () =>
      mockFaucetIdSetting === undefined ? actual.getFaucetIdSetting() : Promise.resolve(mockFaucetIdSetting)
  };
});

// The override write is the storage boundary of the override actions. The apply logic is the real one.
const mockWriteTokenMetadataOverride = jest.fn();
jest.mock('lib/miden/metadata/overrides', () => ({
  ...jest.requireActual('lib/miden/metadata/overrides'),
  writeTokenMetadataOverride: (...args: unknown[]) => mockWriteTokenMetadataOverride(...args)
}));

// This realm's bridge config: the real, unloaded one, or the loaded testnet one a case sets.
let mockBridgeSnapshot: BridgeConfigSnapshot | undefined;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockBridgeSnapshot)
);

let mockNativeAssetId: string | null = null;
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  getNativeAssetIdSync: () => mockNativeAssetId
}));

// The effective network a case moves while a read is out, as a Developer Settings save does.
let mockEffectiveNetwork: { name: MIDEN_NETWORK_NAME; rpcUrl: string } | undefined;
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual<typeof EffectiveEndpointsModule>('lib/miden-chain/effective-endpoints');
  return {
    ...actual,
    getEffectiveNetworkName: () => mockEffectiveNetwork?.name ?? actual.getEffectiveNetworkName(),
    getEffectiveRpcUrl: () => mockEffectiveNetwork?.rpcUrl ?? actual.getEffectiveRpcUrl()
  };
});

// Mock the intercom module
const mockRequest = jest.fn();
const mockIntercomClient = {
  request: mockRequest,
  subscribe: jest.fn(() => () => {})
};
jest.mock('lib/intercom/client', () => ({
  createIntercomClient: jest.fn(() => mockIntercomClient),
  IntercomClient: jest.fn().mockImplementation(() => mockIntercomClient)
}));

// Mock fetchTokenMetadata
jest.mock('lib/miden/metadata', () => ({
  fetchTokenMetadata: jest.fn(),
  MIDEN_METADATA: { name: 'Miden', symbol: 'MIDEN', decimals: 8 }
}));

describe('useWalletStore', () => {
  beforeEach(() => {
    // Reset store to initial state before each test
    useWalletStore.setState({
      status: WalletStatus.Idle,
      accounts: [],
      currentAccount: null,
      networks: [],
      settings: null,
      ownMnemonic: null,
      assetsMetadata: {},
      selectedNetworkId: null,
      confirmation: null,
      isInitialized: false,
      isSyncing: false,
      lastSyncedAt: null,
      storageUnavailable: undefined,
      storageFailure: undefined
    });
    mockRequest.mockReset();
  });

  describe('syncFromBackend', () => {
    it('updates store state from backend', () => {
      const { syncFromBackend } = useWalletStore.getState();

      syncFromBackend({
        status: WalletStatus.Ready,
        storageUnavailable: true,
        storageFailure: 'volatile-failure',
        accounts: [
          {
            publicKey: 'pk1',
            name: 'Account 1',
            isPublic: true,
            type: WalletType.OnChain,
            hdIndex: 0,
            authScheme: 'ecdsa'
          }
        ],
        currentAccount: {
          publicKey: 'pk1',
          name: 'Account 1',
          isPublic: true,
          type: WalletType.OnChain,
          hdIndex: 0,
          authScheme: 'ecdsa'
        },
        networks: [],
        settings: { contacts: [] },
        ownMnemonic: true
      });

      const state = useWalletStore.getState();
      expect(state.status).toBe(WalletStatus.Ready);
      expect(state.storageUnavailable).toBe(true);
      expect(state.storageFailure).toBe('volatile-failure');
      expect(state.accounts).toHaveLength(1);
      expect(state.currentAccount?.publicKey).toBe('pk1');
      expect(state.isInitialized).toBe(true);
      expect(state.lastSyncedAt).toBeGreaterThan(0);
    });

    // The encrypted backup reads its storage index on unlock, once per transition to Ready.
    describe('the backup refresh on unlock', () => {
      const backendState = (status: WalletStatus) => ({
        status,
        accounts: [],
        currentAccount: null,
        networks: [],
        settings: null,
        ownMnemonic: true
      });
      const backupRefreshCalls = () =>
        mockRequest.mock.calls.filter(([req]) => req?.type === WalletMessageType.BackupRefreshRequest);

      beforeEach(() => {
        mockRequest.mockResolvedValue({ type: WalletMessageType.BackupRefreshResponse, outcome: 'unchanged' });
      });

      it('asks for an unlock refresh when the wallet turns Ready', () => {
        useWalletStore.getState().syncFromBackend(backendState(WalletStatus.Ready));

        expect(backupRefreshCalls()).toEqual([[{ type: WalletMessageType.BackupRefreshRequest, reason: 'unlock' }]]);
      });

      it('does not ask again for a sync that finds the wallet Ready already', () => {
        const { syncFromBackend } = useWalletStore.getState();
        syncFromBackend(backendState(WalletStatus.Ready));
        syncFromBackend(backendState(WalletStatus.Ready));

        expect(backupRefreshCalls()).toHaveLength(1);
      });

      it('does not ask while the wallet is locked', () => {
        useWalletStore.getState().syncFromBackend(backendState(WalletStatus.Locked));

        expect(backupRefreshCalls()).toHaveLength(0);
      });

      it('asks again after a lock and a new unlock', () => {
        const { syncFromBackend } = useWalletStore.getState();
        syncFromBackend(backendState(WalletStatus.Ready));
        syncFromBackend(backendState(WalletStatus.Locked));
        syncFromBackend(backendState(WalletStatus.Ready));

        expect(backupRefreshCalls()).toHaveLength(2);
      });

      it('logs a failed unlock refresh and does not throw', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const failure = new Error('backend gone');
        mockRequest.mockRejectedValueOnce(failure);
        try {
          expect(() => useWalletStore.getState().syncFromBackend(backendState(WalletStatus.Ready))).not.toThrow();
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(warn).toHaveBeenCalledWith('[syncFromBackend] the backup refresh on unlock failed:', failure);
        } finally {
          warn.mockRestore();
        }
      });
    });
  });

  describe('encrypted backup actions', () => {
    it('refreshBackup sends the event and returns the outcome', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.BackupRefreshResponse, outcome: 'updated' });

      await expect(useWalletStore.getState().refreshBackup('address-book')).resolves.toBe('updated');
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.BackupRefreshRequest,
        reason: 'address-book'
      });
    });

    it('refreshBackup rejects a response of another type', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.BackupDeleteProfileResponse, outcome: 'updated' });

      await expect(useWalletStore.getState().refreshBackup('foreground')).rejects.toThrow();
    });

    it('deleteBackup sends the delete request and returns the outcome', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.BackupDeleteProfileResponse, outcome: 'disabled' });

      await expect(useWalletStore.getState().deleteBackup()).resolves.toBe('disabled');
      expect(mockRequest).toHaveBeenCalledWith({ type: WalletMessageType.BackupDeleteProfileRequest });
    });

    it('deleteBackup rejects a response of another type', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.BackupRefreshResponse, outcome: 'updated' });

      await expect(useWalletStore.getState().deleteBackup()).rejects.toThrow();
    });
  });

  describe('Borrow loan keys', () => {
    const request: RelaySignRequest = { op: 'authorization', chainId: 8453, nonce: 0 };

    it('asks the backend for a loan address', async () => {
      const address = `0x${'11'.repeat(20)}`;
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.GetBorrowLoanAddressResponse, address });
      await expect(useWalletStore.getState().getBorrowLoanAddress('pk', 2)).resolves.toBe(address);
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.GetBorrowLoanAddressRequest,
        accountPublicKey: 'pk',
        loanIndex: 2
      });
    });

    it('asks the backend to sign, and gives it the Epoch claim', async () => {
      const result = { op: 'batch', digest: '0x11', signature: '0x22' };
      const epochClaim = { nonce: '1', expires: '2', minTokenOut: '3' };
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.SignBorrowLoanResponse, result });
      await expect(useWalletStore.getState().signBorrowLoan('pk', 2, request, epochClaim)).resolves.toBe(result);
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.SignBorrowLoanRequest,
        accountPublicKey: 'pk',
        loanIndex: 2,
        request,
        epochClaim
      });
    });

    it('rejects a response of another type', async () => {
      mockRequest.mockResolvedValue({ type: WalletMessageType.SignRelayResponse });
      await expect(useWalletStore.getState().getBorrowLoanAddress('pk', 2)).rejects.toThrow();
      await expect(useWalletStore.getState().signBorrowLoan('pk', 2, request)).rejects.toThrow();
    });
  });

  // The Guardian cold key has no import path, so nothing may request it: the
  // reveal screen is gone and so is the action behind it.
  it('exposes no Guardian cold-key reveal action', () => {
    expect(useWalletStore.getState()).not.toHaveProperty('revealGuardianKeys');
  });

  describe('editAccountName', () => {
    const mockAccounts = [
      {
        publicKey: 'pk1',
        name: 'Account 1',
        isPublic: true,
        type: WalletType.OnChain,
        hdIndex: 0,
        authScheme: 'ecdsa' as const
      },
      {
        publicKey: 'pk2',
        name: 'Account 2',
        isPublic: false,
        type: WalletType.OnChain,
        hdIndex: 1,
        authScheme: 'ecdsa' as const
      }
    ];

    beforeEach(() => {
      useWalletStore.setState({ accounts: mockAccounts });
    });

    it('optimistically updates account name', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.EditAccountResponse });

      const { editAccountName } = useWalletStore.getState();
      const promise = editAccountName('pk1', 'New Name');

      // Check optimistic update happened immediately
      const stateAfterOptimistic = useWalletStore.getState();
      expect(stateAfterOptimistic.accounts[0]!.name).toBe('New Name');

      await promise;

      // Verify request was made
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.EditAccountRequest,
        accountPublicKey: 'pk1',
        name: 'New Name'
      });
    });

    it('trims whitespace from account name', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.EditAccountResponse });

      const { editAccountName } = useWalletStore.getState();
      await editAccountName('pk1', '  Trimmed Name  ');

      const state = useWalletStore.getState();
      expect(state.accounts[0]!.name).toBe('Trimmed Name');
    });

    it('rolls back on error', async () => {
      mockRequest.mockRejectedValueOnce(new Error('Network error'));

      const { editAccountName } = useWalletStore.getState();

      await expect(editAccountName('pk1', 'Failed Name')).rejects.toThrow('Network error');

      // Verify rollback happened
      const state = useWalletStore.getState();
      expect(state.accounts[0]!.name).toBe('Account 1');
    });

    it('rolls back on invalid response', async () => {
      mockRequest.mockResolvedValueOnce({ type: 'WrongResponseType' });

      const { editAccountName } = useWalletStore.getState();

      await expect(editAccountName('pk1', 'Failed Name')).rejects.toThrow('Invalid response');

      // Verify rollback happened
      const state = useWalletStore.getState();
      expect(state.accounts[0]!.name).toBe('Account 1');
    });
  });

  describe('updateCurrentAccount', () => {
    const mockAccounts = [
      {
        publicKey: 'pk1',
        name: 'Account 1',
        isPublic: true,
        type: WalletType.OnChain,
        hdIndex: 0,
        authScheme: 'ecdsa' as const
      },
      {
        publicKey: 'pk2',
        name: 'Account 2',
        isPublic: false,
        type: WalletType.OnChain,
        hdIndex: 1,
        authScheme: 'ecdsa' as const
      }
    ];

    beforeEach(() => {
      useWalletStore.setState({
        accounts: mockAccounts,
        currentAccount: mockAccounts[0]
      });
    });

    it('optimistically updates current account', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.UpdateCurrentAccountResponse });

      const { updateCurrentAccount } = useWalletStore.getState();
      const promise = updateCurrentAccount('pk2');

      // Check optimistic update happened immediately
      const stateAfterOptimistic = useWalletStore.getState();
      expect(stateAfterOptimistic.currentAccount?.publicKey).toBe('pk2');

      await promise;

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.UpdateCurrentAccountRequest,
        accountPublicKey: 'pk2'
      });
    });

    it('rolls back on error', async () => {
      mockRequest.mockRejectedValueOnce(new Error('Network error'));

      const { updateCurrentAccount } = useWalletStore.getState();

      await expect(updateCurrentAccount('pk2')).rejects.toThrow('Network error');

      // Verify rollback happened
      const state = useWalletStore.getState();
      expect(state.currentAccount?.publicKey).toBe('pk1');
    });

    it('does not update if account not found', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.UpdateCurrentAccountResponse });

      const { updateCurrentAccount } = useWalletStore.getState();
      await updateCurrentAccount('nonexistent');

      // Current account should remain unchanged (optimistic update skipped)
      const state = useWalletStore.getState();
      expect(state.currentAccount?.publicKey).toBe('pk1');
    });
  });

  describe('updateSettings', () => {
    const mockContact = { name: 'Alice', address: 'addr1' };
    const mockSettings = { contacts: [mockContact] };

    beforeEach(() => {
      useWalletStore.setState({ settings: mockSettings });
    });

    it('optimistically updates settings', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.UpdateSettingsResponse });
      const newContact = { name: 'Bob', address: 'addr2' };

      const { updateSettings } = useWalletStore.getState();
      const promise = updateSettings({ contacts: [mockContact, newContact] });

      // Check optimistic update happened immediately
      const stateAfterOptimistic = useWalletStore.getState();
      expect(stateAfterOptimistic.settings?.contacts).toHaveLength(2);

      await promise;

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.UpdateSettingsRequest,
        settings: { contacts: [mockContact, newContact] }
      });
    });

    it('merges partial settings', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.UpdateSettingsResponse });
      const newContacts = [{ name: 'Charlie', address: 'addr3' }];

      const { updateSettings } = useWalletStore.getState();
      await updateSettings({ contacts: newContacts });

      const state = useWalletStore.getState();
      // Note: contacts get replaced, not merged (that's expected behavior)
      expect(state.settings?.contacts).toEqual(newContacts);
    });

    it('rolls back on error', async () => {
      mockRequest.mockRejectedValueOnce(new Error('Network error'));
      const newContacts = [{ name: 'Dave', address: 'addr4' }];

      const { updateSettings } = useWalletStore.getState();

      await expect(updateSettings({ contacts: newContacts })).rejects.toThrow('Network error');

      // Verify rollback happened
      const state = useWalletStore.getState();
      expect(state.settings?.contacts).toEqual([mockContact]);
    });

    it('rolls back only failed keys whose values were not superseded by concurrent updateSettings calls', async () => {
      const concurrent = [mockContact, { name: 'Concurrent', address: 'addr-c' }];
      useWalletStore.setState({ settings: { contacts: [mockContact], isAnalyticsEnabled: false } as any });
      const { updateSettings } = useWalletStore.getState();

      let rej1!: (err: Error) => void;
      mockRequest.mockImplementationOnce(
        () =>
          new Promise((_, rej) => {
            rej1 = rej;
          })
      );
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.UpdateSettingsResponse });
      const call1 = updateSettings({ isAnalyticsEnabled: true } as any);
      await updateSettings({ contacts: concurrent });
      rej1(new Error('first failed'));
      await expect(call1).rejects.toThrow('first failed');
      expect((useWalletStore.getState().settings as any)?.isAnalyticsEnabled).toBe(false);
      expect(useWalletStore.getState().settings?.contacts).toEqual(concurrent);

      // Overlapping write to the same key (`contacts`) must not be rolled back by an older failed write.
      let rejOld!: (err: Error) => void;
      const winner = [{ name: 'Winner', address: 'addr-w' }];
      mockRequest.mockImplementationOnce(
        () =>
          new Promise((_, rej) => {
            rejOld = rej;
          })
      );
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.UpdateSettingsResponse });
      const oldCall = updateSettings({ contacts: [{ name: 'Stale', address: 'addr-s' }] });
      await updateSettings({ contacts: winner });
      rejOld(new Error('stale contacts failed'));
      await expect(oldCall).rejects.toThrow('stale contacts failed');
      expect(useWalletStore.getState().settings?.contacts).toEqual(winner);
    });
  });

  describe('spending-limit actions', () => {
    const draft = { accountId: 'account-a', limit: 90n };

    it('reads the one configuration through a serializable transport response', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.GetSpendingLimitResponse,
        configuration: {
          accountId: 'account-a',
          limit: '90',
          revision: 'revision-1',
          createdAt: 1,
          updatedAt: 2
        }
      });

      await expect(useWalletStore.getState().readSpendingLimit('account-a')).resolves.toEqual({
        accountId: 'account-a',
        limit: 90n,
        revision: 'revision-1',
        createdAt: 1,
        updatedAt: 2
      });
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.GetSpendingLimitRequest,
        accountId: 'account-a'
      });
    });

    it('reports no configuration for an account with none', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.GetSpendingLimitResponse });

      await expect(useWalletStore.getState().readSpendingLimit('account-a')).resolves.toBeUndefined();
    });

    it('serializes a bigint limit and parses the saved response', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.SaveSpendingLimitResponse,
        configuration: {
          accountId: 'account-a',
          limit: '90',
          revision: 'revision-2',
          createdAt: 1,
          updatedAt: 2
        }
      });

      await expect(useWalletStore.getState().saveSpendingLimit(draft, 'revision-1', false)).resolves.toMatchObject({
        limit: 90n,
        revision: 'revision-2'
      });
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.SaveSpendingLimitRequest,
        draft: { accountId: 'account-a', limit: '90' },
        observedRevision: 'revision-1',
        strictlyAuthenticated: false
      });
    });

    it('serializes a spend list and parses its structured preflight assessment', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.AssessSpendingLimitResponse,
        assessment: {
          accountId: 'account-a',
          usdAmount: '20',
          revision: 'revision-1',
          assessedAt: 100,
          breach: {
            spent: '90',
            proposedTotal: '110',
            limit: '100',
            overBy: '10',
            resetAt: 200
          }
        }
      });

      await expect(
        useWalletStore.getState().assessSpendingLimit('account-a', [{ faucetId: 'faucet-a', amount: 20n }])
      ).resolves.toMatchObject({
        usdAmount: 20n,
        breach: { overBy: 10n }
      });
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.AssessSpendingLimitRequest,
        accountId: 'account-a',
        spends: [{ faucetId: 'faucet-a', amount: '20' }]
      });
    });
  });

  describe('strict authentication actions', () => {
    it('loads protectors and verifies a credential', async () => {
      mockRequest
        .mockResolvedValueOnce({
          type: WalletMessageType.GetStrictAuthenticationProtectorsResponse,
          protectors: { hardware: false, password: true }
        })
        .mockResolvedValueOnce({ type: WalletMessageType.VerifyStrictActionAuthenticationResponse });

      await expect(useWalletStore.getState().getStrictAuthenticationProtectors()).resolves.toEqual({
        hardware: false,
        password: true
      });
      await expect(
        useWalletStore.getState().verifyStrictActionAuthentication('secret', 'switch-guardian')
      ).resolves.toBeUndefined();
      expect(mockRequest).toHaveBeenNthCalledWith(1, {
        type: WalletMessageType.GetStrictAuthenticationProtectorsRequest
      });
      expect(mockRequest).toHaveBeenNthCalledWith(2, {
        type: WalletMessageType.VerifyStrictActionAuthenticationRequest,
        credential: 'secret',
        purpose: 'switch-guardian'
      });
    });
  });

  describe('setAssetsMetadata', () => {
    it('merges new metadata with existing', () => {
      useWalletStore.setState({
        assetsMetadata: { asset1: { name: 'Token 1', symbol: 'TK1', decimals: 8 } }
      });

      const { setAssetsMetadata } = useWalletStore.getState();
      setAssetsMetadata({ asset2: { name: 'Token 2', symbol: 'TK2', decimals: 6 } });

      const state = useWalletStore.getState();
      expect(state.assetsMetadata).toEqual({
        asset1: { name: 'Token 1', symbol: 'TK1', decimals: 8 },
        asset2: { name: 'Token 2', symbol: 'TK2', decimals: 6 }
      });
    });
  });

  describe('token metadata overrides', () => {
    const FAUCET = 'mtst1faucet';
    const OTHER = 'mtst1other';
    const NATIVE = 'mtst1native';
    const faucetMetadata = { name: 'Faucet Token', symbol: 'FCT', decimals: 8 };
    const row = (tokenId: string, balance: number, metadata: { name: string; symbol: string; decimals: number }) => ({
      tokenId,
      tokenSlug: metadata.symbol,
      metadata,
      balance,
      fiatPrice: 0,
      change24h: 0
    });

    beforeEach(() => {
      __resetFaucetAssetsMetadataForTest();
      mockWriteTokenMetadataOverride.mockReset().mockResolvedValue({});
      mockNativeAssetId = NATIVE;
      useWalletStore.setState({ tokenMetadataOverrides: {}, balances: {}, tokenPrices: {} });
      useWalletStore.getState().setAssetsMetadata({ [FAUCET]: faucetMetadata, [OTHER]: faucetMetadata });
    });

    afterEach(() => {
      mockNativeAssetId = null;
      mockBridgeSnapshot = undefined;
    });

    it('applies the override to the shown metadata and stores it', async () => {
      await useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'Mine', symbol: 'MN' });

      const state = useWalletStore.getState();
      expect(state.assetsMetadata[FAUCET]).toEqual({ name: 'Mine', symbol: 'MN', decimals: 8 });
      expect(state.assetsMetadata[OTHER]).toEqual(faucetMetadata);
      expect(state.tokenMetadataOverrides).toEqual({ [FAUCET]: { name: 'Mine', symbol: 'MN' } });
      expect(mockWriteTokenMetadataOverride).toHaveBeenCalledWith(FAUCET, { name: 'Mine', symbol: 'MN' });
    });

    it("keeps the override when the faucet metadata comes again, on the faucet's scale", async () => {
      await useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'Mine', symbol: 'MN', decimals: 2 });

      useWalletStore
        .getState()
        .setAssetsMetadata({ [FAUCET]: { ...faucetMetadata, description: 'Described by faucet' } });

      expect(useWalletStore.getState().assetsMetadata[FAUCET]).toStrictEqual({
        name: 'Mine',
        symbol: 'MN',
        decimals: 8,
        description: 'Described by faucet'
      });
    });

    it('shows the faucet values again after a clear', async () => {
      await useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'Mine', symbol: 'MN', decimals: 2 });
      await useWalletStore.getState().clearTokenMetadataOverride(FAUCET);

      const state = useWalletStore.getState();
      expect(state.assetsMetadata[FAUCET]).toEqual(faucetMetadata);
      expect(state.tokenMetadataOverrides).toEqual({});
      expect(mockWriteTokenMetadataOverride).toHaveBeenLastCalledWith(FAUCET, undefined);
    });

    it('does nothing on a clear when no override is set', async () => {
      await useWalletStore.getState().clearTokenMetadataOverride(FAUCET);

      expect(mockWriteTokenMetadataOverride).not.toHaveBeenCalled();
      expect(useWalletStore.getState().assetsMetadata[FAUCET]).toEqual(faucetMetadata);
    });

    it("rescales the balance rows of every account when the user states an unknown-scale token's decimals, and back on a clear", async () => {
      const unknown = { name: 'Unknown', symbol: 'Unknown', decimals: 6, scaleIsUnknown: true };
      useWalletStore.getState().setAssetsMetadata({ [FAUCET]: unknown });
      // 1.5 at the placeholder's guessed 6 decimals is 1500000 base units.
      useWalletStore.setState({
        balances: {
          'account-1': [row(FAUCET, 1.5, unknown), row(OTHER, 3, faucetMetadata)],
          'account-2': [row(FAUCET, 0.25, unknown)]
        }
      });

      await useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'Mine', symbol: 'MN', decimals: 4 });

      let balances = useWalletStore.getState().balances;
      expect(balances['account-1']![0]).toMatchObject({
        tokenId: FAUCET,
        tokenSlug: 'MN',
        balance: 150,
        metadata: { symbol: 'MN', decimals: 4, scaleIsUnknown: false, scaleFromOverride: true }
      });
      expect(balances['account-1']![1]).toMatchObject({ tokenId: OTHER, balance: 3, metadata: faucetMetadata });
      expect(balances['account-2']![0]).toMatchObject({ tokenId: FAUCET, balance: 25 });

      await useWalletStore.getState().clearTokenMetadataOverride(FAUCET);

      balances = useWalletStore.getState().balances;
      expect(balances['account-1']![0]).toMatchObject({ tokenSlug: 'Unknown', balance: 1.5, metadata: unknown });
      expect(balances['account-2']![0]).toMatchObject({ balance: 0.25 });
    });

    it("keeps a known-scale token's balance rows and entry on the faucet's scale when the override carries decimals", async () => {
      useWalletStore.setState({ balances: { 'account-1': [row(FAUCET, 1.5, faucetMetadata)] } });

      await useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'Mine', symbol: 'MN', decimals: 2 });

      const state = useWalletStore.getState();
      expect(state.balances['account-1']![0]).toMatchObject({ tokenSlug: 'MN', balance: 1.5 });
      expect(state.balances['account-1']![0]!.metadata).toStrictEqual({ name: 'Mine', symbol: 'MN', decimals: 8 });
      expect(state.assetsMetadata[FAUCET]).toStrictEqual({ name: 'Mine', symbol: 'MN', decimals: 8 });
    });

    it('makes an unknown-scale token quantifiable when the user states its decimals', async () => {
      const unknown = { name: 'Unknown', symbol: 'Unknown', decimals: 6, scaleIsUnknown: true };
      useWalletStore.getState().setAssetsMetadata({ [FAUCET]: unknown });
      // 2000 base units, divided by the placeholder's guessed 6 decimals.
      useWalletStore.setState({ balances: { 'account-1': [row(FAUCET, 0.002, unknown)] } });

      await useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'Mine', symbol: 'MN', decimals: 3 });

      const state = useWalletStore.getState();
      expect(state.assetsMetadata[FAUCET]).toMatchObject({
        decimals: 3,
        scaleIsUnknown: false,
        scaleFromOverride: true
      });
      expect(state.balances['account-1']![0]).toMatchObject({ balance: 2, metadata: { scaleIsUnknown: false } });
    });

    it('shows the change before the write lands', async () => {
      let finishWrite: () => void = () => {};
      mockWriteTokenMetadataOverride.mockImplementation(
        () =>
          new Promise(resolve => {
            finishWrite = () => resolve({});
          })
      );

      const saved = useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'Mine', symbol: 'MN' });

      expect(useWalletStore.getState().assetsMetadata[FAUCET]!.symbol).toBe('MN');
      finishWrite();
      await saved;
    });

    it('rolls back the metadata and the balances when the write fails', async () => {
      useWalletStore.setState({ balances: { 'account-1': [row(FAUCET, 1.5, faucetMetadata)] } });
      await useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'Old', symbol: 'OLD' });
      mockWriteTokenMetadataOverride.mockRejectedValueOnce(new Error('storage full'));

      await expect(
        useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'New', symbol: 'NEW', decimals: 2 })
      ).rejects.toThrow('storage full');

      const state = useWalletStore.getState();
      expect(state.tokenMetadataOverrides).toEqual({ [FAUCET]: { name: 'Old', symbol: 'OLD' } });
      expect(state.assetsMetadata[FAUCET]).toEqual({ ...faucetMetadata, name: 'Old', symbol: 'OLD' });
      expect(state.balances['account-1']![0]).toMatchObject({ tokenSlug: 'OLD', balance: 1.5 });
    });

    it('rolls back a failed clear', async () => {
      await useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'Mine', symbol: 'MN' });
      mockWriteTokenMetadataOverride.mockRejectedValueOnce(new Error('storage full'));

      await expect(useWalletStore.getState().clearTokenMetadataOverride(FAUCET)).rejects.toThrow('storage full');

      expect(useWalletStore.getState().tokenMetadataOverrides).toEqual({ [FAUCET]: { name: 'Mine', symbol: 'MN' } });
      expect(useWalletStore.getState().assetsMetadata[FAUCET]!.name).toBe('Mine');
    });

    it('refuses an override of the native token', async () => {
      const native = { name: 'Miden', symbol: 'MIDEN', decimals: 6 };
      useWalletStore.getState().setAssetsMetadata({ [NATIVE]: native });

      await expect(
        useWalletStore.getState().setTokenMetadataOverride(NATIVE, { name: 'Fake', symbol: 'FAKE', decimals: 2 })
      ).rejects.toThrow();

      expect(mockWriteTokenMetadataOverride).not.toHaveBeenCalled();
      expect(useWalletStore.getState().assetsMetadata[NATIVE]).toEqual(native);
    });

    it("gives the faucet's own record through faucetMetadataOf, never an entry an override made", async () => {
      await useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'Mine', symbol: 'MN' });
      expect(faucetMetadataOf(FAUCET)).toEqual(faucetMetadata);

      // A faucet with no record: the hydration writes the placeholder with the override on top.
      useWalletStore
        .getState()
        .hydrateTokenMetadataOverrides({ mtst1fresh: { name: 'Fresh', symbol: 'FRS', decimals: 3 } });
      expect(useWalletStore.getState().assetsMetadata.mtst1fresh).toMatchObject({ symbol: 'FRS', decimals: 3 });
      expect(faucetMetadataOf('mtst1fresh')).toBeUndefined();

      useWalletStore.setState(state => ({ assetsMetadata: { ...state.assetsMetadata, mtst1plain: faucetMetadata } }));
      expect(faucetMetadataOf('mtst1plain')).toEqual(faucetMetadata);
    });

    it('keeps the vault read proof of landed rows when overrides are hydrated afterwards', () => {
      const scope = { accountId: 'proof-account', network: 'testnet', rpcUrl: 'https://node' };
      const row = (tokenId: string) =>
        ({
          tokenId,
          tokenSlug: tokenId,
          balance: 3,
          balanceBaseUnits: '3000000',
          fiatPrice: 0,
          change24h: 0,
          metadata: { symbol: tokenId, name: tokenId, decimals: 6 }
        }) as TokenBalanceData;
      const accounts = { 'proof-account': [row('mtst1plain')], 'proof-account-2': [row('mtst1fresh')] };
      for (const [accountId, rows] of Object.entries(accounts)) {
        tagBalanceSnapshot(
          rows,
          { network: 'testnet', effectiveNetwork: 'testnet', rpcUrl: scope.rpcUrl, accountNonce: '1', capturedAt: 1 },
          accountId
        );
      }
      useWalletStore.setState({ balances: accounts });
      useWalletStore
        .getState()
        .hydrateTokenMetadataOverrides({ mtst1fresh: { name: 'Fresh', symbol: 'FRS', decimals: 3 } });
      const landed = useWalletStore.getState().balances;
      expect(landed['proof-account-2']![0]!.metadata.decimals).toBe(3);
      for (const accountId of Object.keys(accounts)) {
        expect(readBalanceSnapshot(landed[accountId]!, { ...scope, accountId })).not.toBeNull();
      }
    });

    it('applies the stored overrides on hydrate and removes the ones storage no longer has', async () => {
      await useWalletStore.getState().setTokenMetadataOverride(FAUCET, { name: 'Mine', symbol: 'MN' });

      useWalletStore.getState().hydrateTokenMetadataOverrides({
        [OTHER]: { name: 'Other', symbol: 'OTH' },
        [NATIVE]: { name: 'Fake', symbol: 'FAKE', decimals: 1 }
      });

      const state = useWalletStore.getState();
      expect(state.assetsMetadata[FAUCET]).toEqual(faucetMetadata);
      expect(state.assetsMetadata[OTHER]).toEqual({ ...faucetMetadata, name: 'Other', symbol: 'OTH' });
      expect(state.assetsMetadata[NATIVE]).toBeUndefined();
    });

    it("keeps testnet iETH's own metadata under an override stored for it, since the wallet names it itself (#477)", async () => {
      // The document lists IETH, which testnet names itself.
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      const IETH = TEST_TOKEN_IETH.faucetId;
      const ieth = { name: 'iETH', symbol: 'IETH', decimals: 8 };
      useWalletStore.getState().setAssetsMetadata({ [IETH]: ieth });

      useWalletStore.getState().hydrateTokenMetadataOverrides({ [IETH]: { name: 'Mine', symbol: 'MINE' } });
      expect(useWalletStore.getState().assetsMetadata[IETH]).toEqual(ieth);

      await expect(
        useWalletStore.getState().setTokenMetadataOverride(IETH, { name: 'Mine', symbol: 'MINE' })
      ).rejects.toThrow('The metadata of this token cannot be overridden');
      expect(mockWriteTokenMetadataOverride).not.toHaveBeenCalled();
      expect(useWalletStore.getState().assetsMetadata[IETH]).toEqual(ieth);
    });

    it("shows the Test Epoch USDC faucet's own record once the bridge config names it (#477)", () => {
      const USDC = TEST_MIDEN_USDC_FAUCET;
      const unknown = { name: 'Unknown', symbol: 'Unknown', decimals: 6, scaleIsUnknown: true };
      useWalletStore.getState().setAssetsMetadata({ [USDC]: unknown });
      // 2000 base units, divided by the placeholder's guessed 6 decimals.
      useWalletStore.setState({ balances: { 'account-1': [row(USDC, 0.002, unknown)] } });

      // Hydrated while the config is still loading: the faucet is not yet one the wallet names.
      useWalletStore
        .getState()
        .hydrateTokenMetadataOverrides({ [USDC]: { name: 'Mine', symbol: 'MINE', decimals: 3 } });
      expect(useWalletStore.getState().assetsMetadata[USDC]).toMatchObject({ symbol: 'MINE', decimals: 3 });
      expect(useWalletStore.getState().balances['account-1']![0]).toMatchObject({ tokenSlug: 'MINE', balance: 2 });

      // The config names it: the provider applies the overrides again.
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      publishMockBridgeSnapshot();
      useWalletStore.getState().hydrateTokenMetadataOverrides(useWalletStore.getState().tokenMetadataOverrides);

      const state = useWalletStore.getState();
      expect(state.assetsMetadata[USDC]).toEqual(unknown);
      expect(state.balances['account-1']![0]).toMatchObject({
        tokenSlug: 'Unknown',
        balance: 0.002,
        metadata: unknown
      });
      expect(mockWriteTokenMetadataOverride).not.toHaveBeenCalled();
    });

    describe('a balance read that lands after an override change', () => {
      const HELD = 'mtst1held';
      const LEGACY = 'mtst1legacy';
      let landRead: (rows: unknown[]) => void = () => {};

      beforeEach(() => {
        mockHeldBalanceRead = () =>
          new Promise(resolve => {
            landRead = resolve;
          });
        mockFaucetIdSetting = LEGACY;
      });

      afterEach(() => {
        mockHeldBalanceRead = null;
        mockFaucetIdSetting = undefined;
      });

      it('shows the override saved while it was in flight, scaled by its decimals', async () => {
        const previous = { name: 'Old', symbol: 'OLD', decimals: 2 };
        useWalletStore.getState().hydrateTokenMetadataOverrides({ [HELD]: previous });
        // What the read built: the placeholder with the override it read, 150000 base units at 2 decimals.
        const builtWith = { ...DEFAULT_TOKEN_METADATA, ...previous, scaleIsUnknown: false, scaleFromOverride: true };
        const read = useWalletStore.getState().fetchBalances('account-1', useWalletStore.getState().assetsMetadata);

        await useWalletStore.getState().setTokenMetadataOverride(HELD, { name: 'New', symbol: 'NEW', decimals: 4 });
        landRead([row(HELD, 1500, builtWith)]);
        await read;

        const landed = useWalletStore.getState().balances['account-1']![0]!;
        expect(landed.tokenSlug).toBe('NEW');
        expect(landed.balance).toBe(15);
        expect(landed.metadata).toMatchObject({ symbol: 'NEW', decimals: 4 });
        expect(useWalletStore.getState().balancesLoading['account-1']).toBe(false);
      });

      it('shows the placeholder for an unresolved faucet whose override was cleared while it was in flight', async () => {
        const UNRESOLVED = 'mtst1unresolved';
        const stated = { name: 'Mine', symbol: 'MN', decimals: 3 };
        useWalletStore.getState().hydrateTokenMetadataOverrides({ [UNRESOLVED]: stated });
        let readOptions: FetchBalancesModule.FetchBalancesOptions | undefined;
        mockHeldBalanceRead = options => {
          readOptions = options;
          return new Promise(resolve => {
            landRead = resolve;
          });
        };
        const read = useWalletStore.getState().fetchBalances('account-1', useWalletStore.getState().assetsMetadata);

        await useWalletStore.getState().clearTokenMetadataOverride(UNRESOLVED);
        // As the reader does when its storage read returned the override: 2000 base units at the stated 3.
        readOptions?.onOverrideApplied?.(UNRESOLVED);
        const builtWith = { ...DEFAULT_TOKEN_METADATA, ...stated, scaleIsUnknown: false, scaleFromOverride: true };
        landRead([row(UNRESOLVED, 2, builtWith)]);
        await read;

        const landed = useWalletStore.getState().balances['account-1']![0]!;
        expect(landed.tokenSlug).toBe('Unknown');
        expect(landed.metadata).toEqual(DEFAULT_TOKEN_METADATA);
        expect(landed.balance).toBe(0.002);
      });

      it('leaves the display row of a legacy faucet setting as the read built it', async () => {
        useWalletStore.getState().setAssetsMetadata({ [LEGACY]: { name: 'Legacy', symbol: 'LEGACY', decimals: 2 } });
        // The read built the display row before the legacy record reached it: the native display metadata.
        const display = getNativeDisplayMetadataSync(undefined, LEGACY);
        const read = useWalletStore.getState().fetchBalances('account-1', {});

        landRead([row(LEGACY, 5, display), row(FAUCET, 1.5, faucetMetadata)]);
        await read;

        const rows = useWalletStore.getState().balances['account-1']!;
        expect(rows[0]).toMatchObject({ tokenSlug: display.symbol, balance: 5, metadata: display });
        expect(rows[1]).toMatchObject({ tokenSlug: 'FCT', balance: 1.5, metadata: faucetMetadata });
      });
    });

    describe("the display row of the faucet-id setting's legacy faucet", () => {
      const LEGACY = 'mtst1legacy';
      const legacyRecord = { name: 'Legacy', symbol: 'LEGACY', decimals: 2 };
      const override = { name: 'Mine', symbol: 'MINE' };
      // The read built the display row before the legacy record reached it: the native display metadata.
      const display = getNativeDisplayMetadataSync(undefined, LEGACY);
      let landRead: (rows: unknown[]) => void = () => {};
      const land = async (account: string, rows: unknown[]) => {
        const read = useWalletStore.getState().fetchBalances(account, {});
        landRead(rows);
        await read;
      };
      const displayRow = (account: string) =>
        useWalletStore.getState().balances[account]!.find(entry => entry.tokenId === LEGACY)!;
      const expectAsBuilt = (account: string) => {
        expect(displayRow(account).tokenSlug).toBe(display.symbol);
        expect(displayRow(account)).toMatchObject({ balance: 5, metadata: display });
      };

      beforeEach(() => {
        useWalletStore.setState({ balancesDisplayFaucetId: {} });
        mockHeldBalanceRead = () =>
          new Promise(resolve => {
            landRead = resolve;
          });
        mockFaucetIdSetting = LEGACY;
        useWalletStore.getState().setAssetsMetadata({ [LEGACY]: legacyRecord });
      });

      afterEach(() => {
        mockHeldBalanceRead = null;
        mockFaucetIdSetting = undefined;
      });

      it("keeps the reader's build when the hydrate brings an override for that faucet", async () => {
        await land('account-1', [row(LEGACY, 5, display)]);

        useWalletStore.getState().hydrateTokenMetadataOverrides({ [LEGACY]: override });

        expectAsBuilt('account-1');
        expect(useWalletStore.getState().assetsMetadata[LEGACY]).toEqual({ ...legacyRecord, ...override });
      });

      it("keeps the reader's build when the user saves an override for that faucet", async () => {
        await land('account-1', [row(LEGACY, 5, display)]);

        await useWalletStore.getState().setTokenMetadataOverride(LEGACY, override);

        expectAsBuilt('account-1');
        expect(useWalletStore.getState().assetsMetadata[LEGACY]).toEqual({ ...legacyRecord, ...override });
      });

      it("keeps the reader's build when the user clears the override of that faucet", async () => {
        useWalletStore.getState().hydrateTokenMetadataOverrides({ [LEGACY]: override });
        await land('account-1', [row(LEGACY, 5, display)]);

        await useWalletStore.getState().clearTokenMetadataOverride(LEGACY);

        expectAsBuilt('account-1');
        expect(useWalletStore.getState().assetsMetadata[LEGACY]).toEqual(legacyRecord);
      });

      it('exempts no row before any read has landed', () => {
        useWalletStore.setState({ balances: { 'account-1': [row(LEGACY, 5, display)] } });

        useWalletStore.getState().hydrateTokenMetadataOverrides({ [LEGACY]: override });

        expect(displayRow('account-1').tokenSlug).toBe('MINE');
      });

      it('still applies the override to the row of an account whose read used no display faucet', async () => {
        await land('account-1', [row(LEGACY, 5, display)]);
        mockFaucetIdSetting = null;
        await land('account-2', [row(LEGACY, 1.25, legacyRecord)]);

        useWalletStore.getState().hydrateTokenMetadataOverrides({ [LEGACY]: override });

        expect(displayRow('account-2').tokenSlug).toBe('MINE');
        expect(displayRow('account-2')).toMatchObject({ balance: 1.25, metadata: { ...legacyRecord, ...override } });
      });

      it('records the display faucet the read built the row for, not the setting when it lands', async () => {
        const read = useWalletStore.getState().fetchBalances('account-1', {});
        mockFaucetIdSetting = null;
        landRead([row(LEGACY, 5, display)]);
        await read;

        useWalletStore.getState().hydrateTokenMetadataOverrides({ [LEGACY]: override });

        expectAsBuilt('account-1');
        expect(useWalletStore.getState().balancesDisplayFaucetId['account-1']).toBe(LEGACY);
      });

      it('lifts the exemption when a later read of that account used no display faucet', async () => {
        await land('account-1', [row(LEGACY, 5, display)]);
        mockFaucetIdSetting = null;
        await land('account-1', [row(LEGACY, 1.25, legacyRecord)]);

        useWalletStore.getState().hydrateTokenMetadataOverrides({ [LEGACY]: override });

        expect(displayRow('account-1').tokenSlug).toBe('MINE');
      });
    });

    describe('decimals the user stated while the scale was unknown', () => {
      const FRESH = 'mtst1fresh';
      const stated = { name: 'Mine', symbol: 'MN', decimals: 3 };
      const unknown = { name: 'Unknown', symbol: 'Unknown', decimals: 6, scaleIsUnknown: true };
      const retiredOverride = { name: 'Mine', symbol: 'MN' };

      it('are dropped when the faucet record with a known scale arrives through setAssetsMetadata', async () => {
        useWalletStore.getState().hydrateTokenMetadataOverrides({ [FRESH]: stated });

        useWalletStore.getState().setAssetsMetadata({ [FRESH]: faucetMetadata });
        await Promise.resolve();

        expect(mockWriteTokenMetadataOverride.mock.calls).toStrictEqual([[FRESH, retiredOverride]]);
        expect(useWalletStore.getState().tokenMetadataOverrides[FRESH]).toStrictEqual(retiredOverride);
        expect(useWalletStore.getState().assetsMetadata[FRESH]).toStrictEqual({
          name: 'Mine',
          symbol: 'MN',
          decimals: 8
        });
      });

      it('are dropped when the faucet record with a known scale arrives through fetchAssetMetadata', async () => {
        const { fetchTokenMetadata } = jest.requireMock('lib/miden/metadata');
        fetchTokenMetadata.mockResolvedValueOnce(faucetMetadata);
        useWalletStore.getState().hydrateTokenMetadataOverrides({ [FRESH]: stated });

        await useWalletStore.getState().fetchAssetMetadata(FRESH);

        expect(mockWriteTokenMetadataOverride.mock.calls).toStrictEqual([[FRESH, retiredOverride]]);
        expect(useWalletStore.getState().tokenMetadataOverrides[FRESH]).toStrictEqual(retiredOverride);
      });

      it('are dropped when the override arrives after the known record, and never for the native token', async () => {
        const native = { name: 'Miden', symbol: 'MIDEN', decimals: 6 };
        useWalletStore.getState().setAssetsMetadata({ [FRESH]: faucetMetadata, [NATIVE]: native });

        useWalletStore
          .getState()
          .hydrateTokenMetadataOverrides({ [FRESH]: stated, [NATIVE]: { name: 'Fake', symbol: 'FAKE', decimals: 1 } });
        await Promise.resolve();

        expect(mockWriteTokenMetadataOverride.mock.calls).toStrictEqual([[FRESH, retiredOverride]]);
        expect(useWalletStore.getState().tokenMetadataOverrides[FRESH]).toStrictEqual(retiredOverride);
      });

      it('stay while the faucet record arriving has an unknown scale', async () => {
        useWalletStore.getState().hydrateTokenMetadataOverrides({ [FRESH]: stated });

        useWalletStore.getState().setAssetsMetadata({ [FRESH]: unknown });
        await Promise.resolve();

        expect(mockWriteTokenMetadataOverride).not.toHaveBeenCalled();
        expect(useWalletStore.getState().tokenMetadataOverrides[FRESH]).toStrictEqual(stated);
        expect(useWalletStore.getState().assetsMetadata[FRESH]).toMatchObject({ decimals: 3, scaleFromOverride: true });
      });
    });
  });

  describe('UI actions', () => {
    it('setSelectedNetworkId updates network', () => {
      const { setSelectedNetworkId } = useWalletStore.getState();
      setSelectedNetworkId('network-1');

      expect(useWalletStore.getState().selectedNetworkId).toBe('network-1');
    });

    it('setConfirmation and resetConfirmation work correctly', () => {
      const { setConfirmation, resetConfirmation } = useWalletStore.getState();

      setConfirmation({ id: 'confirm-1', error: null });
      expect(useWalletStore.getState().confirmation).toEqual({ id: 'confirm-1', error: null });

      resetConfirmation();
      expect(useWalletStore.getState().confirmation).toBeNull();
    });
  });

  describe('Auth actions', () => {
    it('registerWallet sends correct request', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.NewWalletResponse });

      const { registerWallet } = useWalletStore.getState();
      await registerWallet(WalletType.Guardian, 'password123', 'mnemonic words', true);

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.NewWalletRequest,
        walletType: WalletType.Guardian,
        password: 'password123',
        mnemonic: 'mnemonic words',
        ownMnemonic: true
      });
    });

    it('importWalletFromClient sends correct request', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.ImportFromClientResponse });
      const importedAccounts = [
        { accountId: 'account-id', publicKeyCommitment: 'a1b2', authScheme: 'falcon' as const, secretKeyHex: '0102' }
      ];

      const { importWalletFromClient } = useWalletStore.getState();
      await importWalletFromClient('password123', 'mnemonic words', [], importedAccounts);

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.ImportFromClientRequest,
        password: 'password123',
        mnemonic: 'mnemonic words',
        walletAccounts: [],
        importedAccounts
      });
    });

    it('unlock sends correct request', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.UnlockResponse });

      const { unlock } = useWalletStore.getState();
      await unlock('password123');

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.UnlockRequest,
        password: 'password123'
      });
    });

    it('preserves the platform enrollment token returned by the worker', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.PlatformUnlockResponse,
        result: { action: 'begin', enrollmentId: 'token' }
      });
      await expect(
        useWalletStore.getState().platformUnlock({ action: 'begin', expectedCredentialId: null })
      ).resolves.toEqual({ action: 'begin', enrollmentId: 'token' });
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.PlatformUnlockRequest,
        command: { action: 'begin', expectedCredentialId: null }
      });
    });

    it('does not mistake another message response for platform unlock completion', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.UnlockResponse });
      await expect(useWalletStore.getState().platformUnlock({ action: 'state' })).rejects.toThrow('Invalid response');
    });

    it('unlock throws on invalid response', async () => {
      mockRequest.mockResolvedValueOnce({ type: 'WrongType' });

      const { unlock } = useWalletStore.getState();
      await expect(unlock('password123')).rejects.toThrow('Invalid response');
    });
  });

  describe('Account actions', () => {
    it('createAccount sends correct request', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.CreateAccountResponse });
      // createAccount now pulls fresh state right after the create response lands.
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.GetStateResponse,
        state: { status: WalletStatus.Idle, accounts: [], networks: {}, settings: {}, ownMnemonic: false }
      });

      const { createAccount } = useWalletStore.getState();
      await createAccount(WalletType.OnChain, 'My Account');

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.CreateAccountRequest,
        walletType: WalletType.OnChain,
        name: 'My Account'
      });
    });

    it('revealMnemonic returns mnemonic from response', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.RevealMnemonicResponse,
        mnemonic: 'word1 word2 word3'
      });

      const { revealMnemonic } = useWalletStore.getState();
      const result = await revealMnemonic('password123');

      expect(result).toBe('word1 word2 word3');
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.RevealMnemonicRequest,
        password: 'password123'
      });
    });

    it('revealPrivateKey returns hex secret from response', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.RevealPrivateKeyResponse,
        privateKey: 'aabbccdd'
      });

      const { revealPrivateKey } = useWalletStore.getState();
      const result = await revealPrivateKey('pk1', 'password123');

      expect(result).toBe('aabbccdd');
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.RevealPrivateKeyRequest,
        accountPublicKey: 'pk1',
        password: 'password123'
      });
    });

    it('exportAccountFile decodes through the imported Buffer, not a broken global one', async () => {
      // A global Buffer whose from() ignores the encoding argument (public/globals.js once installed
      // one on every extension page) returns an EMPTY array for a bare global decode, so the user is
      // handed a 0-byte account file with a success message. Jest runs on Node, where the real global
      // hides that entirely.
      const realBuffer = (globalThis as any).Buffer;
      (globalThis as any).Buffer = { isBuffer: () => false, from: (a: unknown) => new Uint8Array(a as number) };
      try {
        mockRequest.mockResolvedValueOnce({
          type: WalletMessageType.ExportAccountFileResponse,
          accountFileBase64: 'BAUG'
        });

        const { exportAccountFile } = useWalletStore.getState();

        await expect(exportAccountFile('mtst1account', 'password123')).resolves.toEqual(new Uint8Array([4, 5, 6]));
      } finally {
        (globalThis as any).Buffer = realBuffer;
      }
    });

    it('exportAccountFile decodes the base64 response into bytes', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.ExportAccountFileResponse,
        accountFileBase64: 'BAUG'
      });

      const { exportAccountFile } = useWalletStore.getState();
      const result = await exportAccountFile('mtst1account', 'password123');

      expect(result).toEqual(new Uint8Array([4, 5, 6]));
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.ExportAccountFileRequest,
        accountPublicKey: 'mtst1account',
        password: 'password123'
      });
    });

    it('exportWalletBackupMaterial returns the dedicated snapshot response', async () => {
      const material = { seedPhrase: 'seed', accounts: [], midenClientDbContent: 'db', importedAccounts: [] };
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.ExportWalletBackupMaterialResponse,
        material
      });

      const result = await useWalletStore.getState().exportWalletBackupMaterial('password123');

      expect(result).toBe(material);
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.ExportWalletBackupMaterialRequest,
        password: 'password123'
      });
    });

    it('importAccount returns new account public key from response', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.ImportAccountResponse,
        accountPublicKey: 'imported-pk'
      });

      const { importAccount } = useWalletStore.getState();
      const result = await importAccount('aabbccdd', 'My Imported');

      expect(result).toBe('imported-pk');
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.ImportAccountRequest,
        privateKey: 'aabbccdd',
        name: 'My Imported'
      });
    });
  });

  describe('Signing actions', () => {
    it('signTransaction returns Uint8Array from hex', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.SignTransactionResponse,
        signature: 'abcd'
      });

      const { signTransaction } = useWalletStore.getState();
      const result = await signTransaction('pk1', 'tx-data');

      expect(result).toEqual(new Uint8Array([0xab, 0xcd]));
    });

    it('getAuthSecretKey returns key', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.GetAuthSecretKeyResponse,
        key: 'secret-key-123'
      });

      const { getAuthSecretKey } = useWalletStore.getState();
      const result = await getAuthSecretKey('key-id');

      expect(result).toBe('secret-key-123');
    });

    it('carries the rotation proposal scope into the signing request', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.SignWordResponse, signature: '0xword-sig' });

      await useWalletStore.getState().signWord('pub', '0xword', 'rotation-id', true);

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.SignWordRequest,
        publicKey: 'pub',
        wordHex: '0xword',
        transactionId: 'rotation-id',
        rotationProposal: true
      });
    });

    it('signWord posts a SignWordRequest and returns the signature string', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.SignWordResponse,
        signature: '0xword-sig'
      });

      const { signWord } = useWalletStore.getState();
      const result = await signWord('pub-key', '0xword-hex');

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.SignWordRequest,
        publicKey: 'pub-key',
        wordHex: '0xword-hex'
      });
      expect(result).toBe('0xword-sig');
    });

    it('signWord throws on a type-mismatched response', async () => {
      mockRequest.mockResolvedValueOnce({ type: 'WrongType' });

      const { signWord } = useWalletStore.getState();
      await expect(signWord('pk', 'word')).rejects.toThrow('Invalid response');
    });

    it('getPublicKeyForCommitment posts a GetPublicKeyForCommitmentRequest and returns the pubkey', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.GetPublicKeyForCommitmentResponse,
        publicKey: 'derived-pub-key'
      });

      const { getPublicKeyForCommitment } = useWalletStore.getState();
      const result = await getPublicKeyForCommitment('commit-hash');

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.GetPublicKeyForCommitmentRequest,
        commitment: 'commit-hash'
      });
      expect(result).toBe('derived-pub-key');
    });

    it('getPublicKeyForCommitment throws on a type-mismatched response', async () => {
      mockRequest.mockResolvedValueOnce({ type: 'WrongType' });

      const { getPublicKeyForCommitment } = useWalletStore.getState();
      await expect(getPublicKeyForCommitment('x')).rejects.toThrow('Invalid response');
    });

    it('importHotKeyPair posts an ImportHotKeyPairRequest', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.ImportHotKeyPairResponse });

      await useWalletStore.getState().importHotKeyPair('acc', 'hot:evm');

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.ImportHotKeyPairRequest,
        accountPublicKey: 'acc',
        keyPairPayload: 'hot:evm'
      });
    });

    it('swapHotKey posts a SwapHotKeyRequest carrying the expectation (#1233)', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.SwapHotKeyResponse });

      const { swapHotKey } = useWalletStore.getState();
      await swapHotKey('acc', 'new-pub', null);

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.SwapHotKeyRequest,
        accountPublicKey: 'acc',
        newHotPubKey: 'new-pub',
        expectedHotPubKey: null
      });
    });

    // A completion passes no expectation, and a null one would refuse every keyed swap (#1233).
    it('swapHotKey posts no expectation when the caller passes none (#1233)', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.SwapHotKeyResponse });

      const { swapHotKey } = useWalletStore.getState();
      await swapHotKey('acc', 'new-pub');

      expect(mockRequest.mock.calls[0]?.[0]).toEqual({
        type: WalletMessageType.SwapHotKeyRequest,
        accountPublicKey: 'acc',
        newHotPubKey: 'new-pub'
      });
    });

    it('setGuardianOperatorCommitment posts a SetGuardianOperatorCommitmentRequest', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.SetGuardianOperatorCommitmentResponse });

      const { setGuardianOperatorCommitment } = useWalletStore.getState();
      await setGuardianOperatorCommitment('pub-key', 'commitment-hex');

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.SetGuardianOperatorCommitmentRequest,
        accountPublicKey: 'pub-key',
        guardianOperatorCommitment: 'commitment-hex'
      });
    });

    it('setGuardianOperatorCommitment throws on a type-mismatched response', async () => {
      mockRequest.mockResolvedValueOnce({ type: 'WrongType' });

      const { setGuardianOperatorCommitment } = useWalletStore.getState();
      await expect(setGuardianOperatorCommitment('pk', 'commitment-hex')).rejects.toThrow('Invalid response');
    });

    it('setGuardianSyncStatus posts a SetGuardianSyncStatusRequest', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.SetGuardianSyncStatusResponse });

      const { setGuardianSyncStatus } = useWalletStore.getState();
      await setGuardianSyncStatus('pub-key', 'needs-user-input');

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.SetGuardianSyncStatusRequest,
        accountPublicKey: 'pub-key',
        guardianSyncStatus: 'needs-user-input'
      });
    });

    it('markHotKeyRotatedOut posts a MarkHotKeyRotatedOutRequest', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.MarkHotKeyRotatedOutResponse });

      const { markHotKeyRotatedOut } = useWalletStore.getState();
      await markHotKeyRotatedOut('pub-key', 'hot-1', '0xabc');

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.MarkHotKeyRotatedOutRequest,
        accountPublicKey: 'pub-key',
        hotPublicKey: 'hot-1',
        onChainHotCommitment: '0xabc'
      });
    });

    it('retireRotatedOutHotKey posts a RetireRotatedOutHotKeyRequest carrying the expected key', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.RetireRotatedOutHotKeyResponse });

      const { retireRotatedOutHotKey } = useWalletStore.getState();
      await retireRotatedOutHotKey('pub-key', 'hot-1');

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.RetireRotatedOutHotKeyRequest,
        accountPublicKey: 'pub-key',
        expectedHotPubKey: 'hot-1'
      });
    });

    it('setGuardianSyncStatus throws on a type-mismatched response', async () => {
      mockRequest.mockResolvedValueOnce({ type: 'WrongType' });

      const { setGuardianSyncStatus } = useWalletStore.getState();
      await expect(setGuardianSyncStatus('pk', 'needs-user-input')).rejects.toThrow('Invalid response');
    });

    it('checkGuardianDrift posts a CheckGuardianDriftRequest and returns the resolved status', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.CheckGuardianDriftResponse,
        guardianSyncStatus: 'needs-user-input'
      });

      const { checkGuardianDrift } = useWalletStore.getState();
      const status = await checkGuardianDrift('pub-key');

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.CheckGuardianDriftRequest,
        accountPublicKey: 'pub-key'
      });
      expect(status).toBe('needs-user-input');
    });

    it('checkGuardianDrift throws on a type-mismatched response', async () => {
      mockRequest.mockResolvedValueOnce({ type: 'WrongType' });

      const { checkGuardianDrift } = useWalletStore.getState();
      await expect(checkGuardianDrift('pk')).rejects.toThrow('Invalid response');
    });

    it('applyUserGuardianEndpoint posts an ApplyUserGuardianEndpointRequest and returns the outcome', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.ApplyUserGuardianEndpointResponse,
        outcome: 'applied'
      });

      const { applyUserGuardianEndpoint } = useWalletStore.getState();
      const outcome = await applyUserGuardianEndpoint('pub-key', 'https://mine');

      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.ApplyUserGuardianEndpointRequest,
        accountPublicKey: 'pub-key',
        guardianEndpoint: 'https://mine'
      });
      expect(outcome).toBe('applied');
    });

    it('applyUserGuardianEndpoint throws on a type-mismatched response', async () => {
      mockRequest.mockResolvedValueOnce({ type: 'WrongType' });

      const { applyUserGuardianEndpoint } = useWalletStore.getState();
      await expect(applyUserGuardianEndpoint('pk', 'https://mine')).rejects.toThrow('Invalid response');
    });
  });

  describe('Asset actions', () => {
    it('fetchAssetMetadata fetches and stores metadata', async () => {
      const { fetchTokenMetadata } = jest.requireMock('lib/miden/metadata');
      fetchTokenMetadata.mockResolvedValueOnce({ name: 'New Token', symbol: 'NEW', decimals: 6 });

      const { fetchAssetMetadata } = useWalletStore.getState();
      const result = await fetchAssetMetadata('asset-id');

      expect(result).toEqual({ name: 'New Token', symbol: 'NEW', decimals: 6 });
      expect(useWalletStore.getState().assetsMetadata['asset-id']).toEqual({
        name: 'New Token',
        symbol: 'NEW',
        decimals: 6
      });
    });

    it('fetchAssetMetadata returns null on error', async () => {
      const { fetchTokenMetadata } = jest.requireMock('lib/miden/metadata');
      fetchTokenMetadata.mockRejectedValueOnce(new Error('Not found'));

      const { fetchAssetMetadata } = useWalletStore.getState();
      const result = await fetchAssetMetadata('unknown-asset');

      expect(result).toBeNull();
    });
  });

  describe('DApp actions', () => {
    it('getDAppPayload returns payload from response', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppGetPayloadResponse,
        payload: { someData: 'test' }
      });

      const { getDAppPayload } = useWalletStore.getState();
      const result = await getDAppPayload('request-id');

      expect(result).toEqual({ someData: 'test' });
      expect(mockRequest).toHaveBeenCalledWith({
        type: MidenMessageType.DAppGetPayloadRequest,
        id: 'request-id'
      });
    });

    it('confirmDAppPermission sends correct request when confirmed', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppPermConfirmationResponse
      });

      const { confirmDAppPermission } = useWalletStore.getState();
      await confirmDAppPermission('req-id', true, 'account-123', 'none' as any, {} as any);

      expect(mockRequest).toHaveBeenCalledWith({
        type: MidenMessageType.DAppPermConfirmationRequest,
        id: 'req-id',
        confirmed: true,
        accountPublicKey: 'account-123',
        privateDataPermission: 'none',
        allowedPrivateData: {}
      });
    });

    it('confirmDAppPermission sends empty account when not confirmed', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppPermConfirmationResponse
      });

      const { confirmDAppPermission } = useWalletStore.getState();
      await confirmDAppPermission('req-id', false, 'account-123', 'none' as any, {} as any);

      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          confirmed: false,
          accountPublicKey: ''
        })
      );
    });

    it('confirmDAppSign sends correct request', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppSignConfirmationResponse
      });

      const { confirmDAppSign } = useWalletStore.getState();
      await confirmDAppSign('req-id', true);

      expect(mockRequest).toHaveBeenCalledWith({
        type: MidenMessageType.DAppSignConfirmationRequest,
        id: 'req-id',
        confirmed: true
      });
    });

    it('confirmDAppPrivateNotes sends correct request', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppPrivateNotesConfirmationResponse
      });

      const { confirmDAppPrivateNotes } = useWalletStore.getState();
      await confirmDAppPrivateNotes('req-id', true);

      expect(mockRequest).toHaveBeenCalledWith({
        type: MidenMessageType.DAppPrivateNotesConfirmationRequest,
        id: 'req-id',
        confirmed: true
      });
    });

    it('confirmDAppAssets sends correct request', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppAssetsConfirmationResponse
      });

      const { confirmDAppAssets } = useWalletStore.getState();
      await confirmDAppAssets('req-id', false);

      expect(mockRequest).toHaveBeenCalledWith({
        type: MidenMessageType.DAppAssetsConfirmationRequest,
        id: 'req-id',
        confirmed: false
      });
    });

    it('confirmDAppUnlock sends correct request', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppUnlockConfirmationResponse
      });

      const { confirmDAppUnlock } = useWalletStore.getState();
      await confirmDAppUnlock('req-id');

      expect(mockRequest).toHaveBeenCalledWith({
        type: MidenMessageType.DAppUnlockConfirmationRequest,
        id: 'req-id'
      });
    });

    it('confirmDAppImportPrivateNote sends correct request', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppImportPrivateNoteConfirmationResponse
      });

      const { confirmDAppImportPrivateNote } = useWalletStore.getState();
      await confirmDAppImportPrivateNote('req-id', true);

      expect(mockRequest).toHaveBeenCalledWith({
        type: MidenMessageType.DAppImportPrivateNoteConfirmationRequest,
        id: 'req-id',
        confirmed: true
      });
    });

    it('confirmDAppConsumableNotes sends correct request', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppConsumableNotesConfirmationResponse
      });

      const { confirmDAppConsumableNotes } = useWalletStore.getState();
      await confirmDAppConsumableNotes('req-id', true);

      expect(mockRequest).toHaveBeenCalledWith({
        type: MidenMessageType.DAppConsumableNotesConfirmationRequest,
        id: 'req-id',
        confirmed: true
      });
    });

    it('confirmDAppTransaction sends strict-authentication success only when supplied', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppTransactionConfirmationResponse
      });

      const { confirmDAppTransaction } = useWalletStore.getState();
      await confirmDAppTransaction('req-id', true, true, true);

      expect(mockRequest).toHaveBeenCalledWith({
        type: MidenMessageType.DAppTransactionConfirmationRequest,
        id: 'req-id',
        confirmed: true,
        delegate: true,
        spendingLimitAuthenticated: true
      });
    });

    it('getAllDAppSessions returns sessions from response', async () => {
      const mockSessions = { 'https://example.com': [{ accountId: 'acc1' }] };
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppGetAllSessionsResponse,
        sessions: mockSessions
      });

      const { getAllDAppSessions } = useWalletStore.getState();
      const result = await getAllDAppSessions();

      expect(result).toEqual(mockSessions);
    });

    it('removeDAppSession sends correct request', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppRemoveSessionResponse
      });

      const { removeDAppSession } = useWalletStore.getState();
      await removeDAppSession('https://example.com');

      expect(mockRequest).toHaveBeenCalledWith({
        type: MidenMessageType.DAppRemoveSessionRequest,
        origin: 'https://example.com'
      });
    });
  });

  describe('USDCx burn fee estimate', () => {
    it('asks for the account and chain and decodes the reserve as a bigint', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.EstimateUsdcxBurnFeeResponse,
        outcome: 'measured',
        feeReserve: '9007199254740993',
        faucetId: 'native',
        scope: 'source-scope'
      });

      await expect(useWalletStore.getState().estimateUsdcxBurnFee('mm1account', 5042002)).resolves.toEqual({
        outcome: 'measured',
        reserve: 9007199254740993n,
        faucetId: 'native',
        scope: 'source-scope'
      });
      expect(mockRequest).toHaveBeenCalledWith({
        type: WalletMessageType.EstimateUsdcxBurnFeeRequest,
        accountPublicKey: 'mm1account',
        destinationChainId: 5042002
      });
    });

    it('decodes a measured zero as a measurement', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.EstimateUsdcxBurnFeeResponse,
        outcome: 'measured',
        feeReserve: '0',
        faucetId: 'native',
        scope: 'source-scope'
      });

      await expect(useWalletStore.getState().estimateUsdcxBurnFee('mm1account', 5042002)).resolves.toStrictEqual({
        outcome: 'measured',
        reserve: 0n,
        faucetId: 'native',
        scope: 'source-scope'
      });
    });

    it('preserves a fixed failed-measurement reason across intercom', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.EstimateUsdcxBurnFeeResponse,
        outcome: 'failed',
        failure: 'dry_run_failed',
        message: 'private-account amount=123'
      });
      await expect(useWalletStore.getState().estimateUsdcxBurnFee('mm1account', 5042002)).resolves.toEqual({
        outcome: 'failed',
        failure: 'dry_run_failed'
      });
    });

    it('drops unknown failed-measurement metadata from intercom', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.EstimateUsdcxBurnFeeResponse,
        outcome: 'failed',
        failure: 'private-account amount=123'
      });
      await expect(useWalletStore.getState().estimateUsdcxBurnFee('mm1account', 5042002)).resolves.toEqual({
        outcome: 'failed'
      });
    });

    it.each<'busy' | 'failed'>(['busy', 'failed'])('decodes %s as itself, with no reserve', async outcome => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.EstimateUsdcxBurnFeeResponse, outcome });

      await expect(useWalletStore.getState().estimateUsdcxBurnFee('mm1account', 5042002)).resolves.toStrictEqual({
        outcome
      });
    });
  });

  describe('Fiat currency actions', () => {
    it('setSelectedFiatCurrency updates currency', () => {
      const { setSelectedFiatCurrency } = useWalletStore.getState();
      const eurCurrency = { name: 'EUR' as any, fullname: 'Euro', apiLabel: 'eur', symbol: '€' };
      setSelectedFiatCurrency(eurCurrency);

      expect(useWalletStore.getState().selectedFiatCurrency).toEqual(eurCurrency);
    });

    it('setFiatRates updates rates', () => {
      const { setFiatRates } = useWalletStore.getState();
      const rates = { usd: 1.5, eur: 1.3 };
      setFiatRates(rates);

      expect(useWalletStore.getState().fiatRates).toEqual(rates);
    });

    it('fetchFiatRates fetches and sets rates', async () => {
      const { fetchFiatRates } = useWalletStore.getState();
      await fetchFiatRates();

      const state = useWalletStore.getState();
      expect(state.fiatRates).toEqual({ usd: 1 });
      expect(state.fiatRatesLoading).toBe(false);
    });

    it('fetchFiatRates skips if already loading', async () => {
      useWalletStore.setState({ fiatRatesLoading: true });

      const { fetchFiatRates } = useWalletStore.getState();
      await fetchFiatRates();

      // Should not change anything since it's already loading
      expect(useWalletStore.getState().fiatRatesLoading).toBe(true);
    });
  });

  describe('Request error handling', () => {
    it('throws when response has no type property', async () => {
      // Return a response without 'type' property
      mockRequest.mockResolvedValueOnce({ data: 'no type field' });

      const { unlock } = useWalletStore.getState();
      await expect(unlock('password123')).rejects.toThrow('Invalid response received.');
    });
  });

  describe('Selectors', () => {
    it('selectIsReady returns true when status is Ready', () => {
      const state = { status: WalletStatus.Ready } as any;
      expect(selectIsReady(state)).toBe(true);
    });

    it('selectIsReady returns false for other statuses', () => {
      expect(selectIsReady({ status: WalletStatus.Locked } as any)).toBe(false);
      expect(selectIsReady({ status: WalletStatus.Idle } as any)).toBe(false);
    });

    it('selectIsLocked returns true when status is Locked', () => {
      const state = { status: WalletStatus.Locked } as any;
      expect(selectIsLocked(state)).toBe(true);
    });

    it('selectIsLocked returns false for other statuses', () => {
      expect(selectIsLocked({ status: WalletStatus.Ready } as any)).toBe(false);
      expect(selectIsLocked({ status: WalletStatus.Idle } as any)).toBe(false);
    });

    it('selectIsIdle returns true when status is Idle', () => {
      const state = { status: WalletStatus.Idle } as any;
      expect(selectIsIdle(state)).toBe(true);
    });

    it('selectIsIdle returns false for other statuses', () => {
      expect(selectIsIdle({ status: WalletStatus.Ready } as any)).toBe(false);
      expect(selectIsIdle({ status: WalletStatus.Locked } as any)).toBe(false);
    });
  });

  describe('getIntercom', () => {
    it('returns singleton IntercomClient', () => {
      const client1 = getIntercom();
      const client2 = getIntercom();
      expect(client1).toBe(client2);
    });
  });

  describe('reloadEndpointOverridesInSW', () => {
    it('sends a ReloadEndpointOverridesRequest and resolves on completion', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.ReloadEndpointOverridesResponse });
      await expect(reloadEndpointOverridesInSW()).resolves.toBeUndefined();
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({ type: WalletMessageType.ReloadEndpointOverridesRequest })
      );
    });

    it('swallows a failed request instead of rejecting', async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockRequest.mockRejectedValueOnce(new Error('port disconnected'));

      await expect(reloadEndpointOverridesInSW()).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith('[reloadEndpointOverridesInSW] failed to nudge SW:', expect.any(Error));

      warnSpy.mockRestore();
    });

    it('resolves after a bounded timeout instead of hanging forever when the request never settles (e.g. the SW port disconnects mid-request, which IntercomClient does not surface as a rejection)', async () => {
      jest.useFakeTimers();
      try {
        mockRequest.mockImplementationOnce(() => new Promise(() => {})); // never settles

        const settled = jest.fn();
        reloadEndpointOverridesInSW().then(settled);

        // Still pending well before the timeout — proves this isn't just a same-tick resolve.
        await Promise.resolve();
        expect(settled).not.toHaveBeenCalled();

        await jest.advanceTimersByTimeAsync(4000);
        expect(settled).toHaveBeenCalledTimes(1);
        expect(settled).toHaveBeenCalledWith(undefined);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // ── Additional coverage for action methods ────────────────────────

  describe('registerWallet / importWalletFromClient / unlock', () => {
    it('registerWallet sends NewWalletRequest', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.NewWalletResponse });
      await useWalletStore.getState().registerWallet(WalletType.Guardian, 'pw', 'mnemonic-12', false);
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({ type: WalletMessageType.NewWalletRequest, password: 'pw' })
      );
    });

    it('registerWallet throws on invalid response', async () => {
      mockRequest.mockResolvedValueOnce({ type: 'wrong' });
      await expect(useWalletStore.getState().registerWallet(WalletType.Guardian, 'pw', 'm', false)).rejects.toThrow();
    });

    it('importWalletFromClient sends ImportFromClientRequest', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.ImportFromClientResponse });
      const importedAccounts = [
        { accountId: 'account-id', publicKeyCommitment: 'a1b2', authScheme: 'falcon' as const, secretKeyHex: '0102' }
      ];
      await useWalletStore.getState().importWalletFromClient('pw', 'm', [], importedAccounts);
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          type: WalletMessageType.ImportFromClientRequest,
          importedAccounts
        })
      );
    });

    it('unlock sends UnlockRequest', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.UnlockResponse });
      await useWalletStore.getState().unlock('pw');
      expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({ type: WalletMessageType.UnlockRequest }));
    });
  });

  describe('createAccount', () => {
    it('sends CreateAccountRequest with walletType and name', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.CreateAccountResponse });
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.GetStateResponse,
        state: { status: WalletStatus.Idle, accounts: [], networks: {}, settings: {}, ownMnemonic: false }
      });
      await useWalletStore.getState().createAccount(WalletType.OnChain, 'My Account');
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          type: WalletMessageType.CreateAccountRequest,
          walletType: WalletType.OnChain,
          name: 'My Account'
        })
      );
    });

    it('throws on invalid response', async () => {
      mockRequest.mockResolvedValueOnce({ type: 'wrong' });
      await expect(useWalletStore.getState().createAccount(WalletType.OnChain, 'x')).rejects.toThrow();
      expect(mockRequest).toHaveBeenCalledTimes(1);
      expect(mockRequest.mock.calls.some(([request]) => request.type === WalletMessageType.GetStateRequest)).toBe(
        false
      );
    });
  });

  describe('post-action state refresh during backend startup', () => {
    const cases = [
      ['createAccount', WalletMessageType.CreateAccountResponse, WalletMessageType.CreateAccountRequest],
      ['removeSeedPhrase', WalletMessageType.RemoveSeedPhraseResponse, WalletMessageType.RemoveSeedPhraseRequest]
    ] as const;

    type PostAction = (typeof cases)[number][0];

    function seedReady() {
      const accounts = [
        {
          publicKey: 'pk1',
          name: 'Account 1',
          isPublic: true,
          type: WalletType.OnChain,
          hdIndex: 0,
          authScheme: 'ecdsa' as const
        }
      ];
      useWalletStore.setState({
        status: WalletStatus.Ready,
        isInitialized: true,
        accounts,
        currentAccount: accounts[0],
        ownMnemonic: true,
        seedPhraseStatus: 'stored'
      });
      return accounts;
    }

    function start(action: PostAction) {
      return action === 'createAccount'
        ? useWalletStore.getState().createAccount(WalletType.OnChain, 'New account')
        : useWalletStore.getState().removeSeedPhrase('password');
    }

    function watch(action: PostAction) {
      let settled = false;
      const outcome = start(action).then(value => {
        settled = true;
        return value;
      });
      // Keep a rejection handled while timers advance; the original promise still rejects for the assertion.
      void outcome.catch(() => {
        settled = true;
      });
      return { outcome, isSettled: () => settled };
    }

    function mutationCalls(requestType: (typeof cases)[number][2]) {
      return mockRequest.mock.calls.filter(([request]) => request.type === requestType);
    }

    function expectPendingLeftReady(action: PostAction, accounts: ReturnType<typeof seedReady>) {
      const state = useWalletStore.getState();
      expect(state.status).toBe(WalletStatus.Ready);
      expect(state.accounts).toBe(accounts);
      expect(state.currentAccount).toBe(accounts[0]);
      expect(state.isInitialized).toBe(true);
      expect(state.seedPhraseStatus).toBe(action === 'removeSeedPhrase' ? 'removed' : 'stored');
    }

    it.each(cases)(
      '%s resolves pending when a refresh request never responds without repeating the action',
      async (action, responseType, requestType) => {
        jest.useFakeTimers();
        try {
          const accounts = seedReady();
          let refreshSignal: AbortSignal | undefined;
          let hungPending = true;
          mockRequest.mockResolvedValueOnce({ type: responseType }).mockImplementationOnce((_request, options) => {
            refreshSignal = options?.signal;
            const hung = new Promise(() => {});
            void hung.then(
              () => {
                hungPending = false;
              },
              () => {
                hungPending = false;
              }
            );
            return hung;
          });
          const watched = watch(action);
          await jest.advanceTimersByTimeAsync(60_000);
          await expect(watched.outcome).resolves.toBe('pending');
          expect(watched.isSettled()).toBe(true);
          expect(refreshSignal?.aborted).toBe(true);
          expect(hungPending).toBe(true);
          expect(mutationCalls(requestType)).toHaveLength(1);
          expect(useWalletStore.getState().status).toBe(WalletStatus.Ready);
          expect(useWalletStore.getState().accounts).toBe(accounts);
        } finally {
          jest.useRealTimers();
        }
      }
    );

    it.each(cases)(
      '%s resolves pending when the backend never initializes',
      async (action, responseType, requestType) => {
        jest.useFakeTimers();
        try {
          seedReady();
          mockRequest.mockResolvedValueOnce({ type: responseType }).mockResolvedValue({
            type: WalletMessageType.GetStateResponse,
            state: { backendInitialized: false }
          });
          const watched = watch(action);
          await jest.advanceTimersByTimeAsync(60_000);
          await expect(watched.outcome).resolves.toBe('pending');
          expect(watched.isSettled()).toBe(true);
          expect(mutationCalls(requestType)).toHaveLength(1);
          expect(useWalletStore.getState().status).toBe(WalletStatus.Ready);
          const callsAtSettlement = mockRequest.mock.calls.length;
          await jest.advanceTimersByTimeAsync(10_000);
          expect(mockRequest).toHaveBeenCalledTimes(callsAtSettlement);
        } finally {
          jest.useRealTimers();
        }
      }
    );

    it.each(cases)(
      '%s returns synced after one uninitialized answer without repeating the mutation',
      async (action, responseType) => {
        jest.useFakeTimers();
        try {
          useWalletStore.setState({ status: WalletStatus.Ready, isInitialized: true });
          const pending = {
            status: WalletStatus.Idle,
            accounts: [],
            currentAccount: null,
            networks: [],
            settings: null,
            ownMnemonic: null,
            backendInitialized: false
          };
          const ready = { ...pending, status: WalletStatus.Locked, backendInitialized: true };
          mockRequest
            .mockResolvedValueOnce({ type: responseType })
            .mockResolvedValueOnce({ type: WalletMessageType.GetStateResponse, state: pending })
            .mockResolvedValueOnce({ type: WalletMessageType.GetStateResponse, state: ready });
          let settled = false;
          const operation = start(action).then(value => {
            settled = true;
            return value;
          });
          for (let i = 0; i < 10; i++) await Promise.resolve();
          expect(useWalletStore.getState().status).toBe(WalletStatus.Ready);
          expect(settled).toBe(false);
          await jest.advanceTimersByTimeAsync(250);
          await expect(operation).resolves.toBe('synced');
          expect(useWalletStore.getState().status).toBe(WalletStatus.Locked);
          expect(mockRequest).toHaveBeenCalledTimes(3);
        } finally {
          jest.useRealTimers();
        }
      }
    );

    it.each([
      ['createAccount', WalletMessageType.CreateAccountResponse, true],
      ['createAccount', WalletMessageType.CreateAccountResponse, undefined],
      ['removeSeedPhrase', WalletMessageType.RemoveSeedPhraseResponse, true],
      ['removeSeedPhrase', WalletMessageType.RemoveSeedPhraseResponse, undefined]
    ] as const)('%s returns synced for initialized Idle with marker %s', async (action, responseType, marker) => {
      mockRequest.mockResolvedValueOnce({ type: responseType }).mockResolvedValueOnce({
        type: WalletMessageType.GetStateResponse,
        state: {
          status: WalletStatus.Idle,
          accounts: [],
          currentAccount: null,
          networks: [],
          settings: null,
          ownMnemonic: null,
          backendInitialized: marker
        }
      });
      await expect(start(action)).resolves.toBe('synced');
      expect(useWalletStore.getState().status).toBe(WalletStatus.Idle);
      expect(useWalletStore.getState().isInitialized).toBe(true);
      expect(mockRequest).toHaveBeenCalledTimes(2);
    });

    it.each(cases)('%s resolves pending when the refresh fails without retrying', async (action, responseType) => {
      const accounts = seedReady();
      mockRequest.mockResolvedValueOnce({ type: responseType }).mockRejectedValueOnce(new Error('refresh failed'));
      await expect(start(action)).resolves.toBe('pending');
      expect(mockRequest).toHaveBeenCalledTimes(2);
      expectPendingLeftReady(action, accounts);
    });

    it.each(cases)('%s resolves pending when GetState has an invalid type', async (action, responseType) => {
      const accounts = seedReady();
      mockRequest.mockResolvedValueOnce({ type: responseType }).mockResolvedValueOnce({ type: 'not-state' });
      await expect(start(action)).resolves.toBe('pending');
      expect(mockRequest).toHaveBeenCalledTimes(2);
      expectPendingLeftReady(action, accounts);
    });

    it.each(cases)('%s rejects a mutation failure before any refresh', async (action, _responseType, requestType) => {
      const accounts = seedReady();
      mockRequest.mockRejectedValueOnce(new Error('mutation failed'));
      await expect(start(action)).rejects.toThrow('mutation failed');
      expect(mockRequest).toHaveBeenCalledTimes(1);
      expect(mutationCalls(requestType)).toHaveLength(1);
      expect(useWalletStore.getState().status).toBe(WalletStatus.Ready);
      expect(useWalletStore.getState().accounts).toBe(accounts);
      expect(useWalletStore.getState().seedPhraseStatus).toBe('stored');
    });

    it.each(cases)('%s returns synced after one lost refresh and stores that state', async (action, responseType) => {
      jest.useFakeTimers();
      try {
        seedReady();
        let refreshSignal: AbortSignal | undefined;
        let hungPending = true;
        const landed = {
          status: WalletStatus.Locked,
          accounts: [
            {
              publicKey: 'pk-created',
              name: 'Created',
              isPublic: true,
              type: WalletType.OnChain,
              hdIndex: 1,
              authScheme: 'ecdsa' as const
            }
          ],
          currentAccount: null,
          networks: [],
          settings: null,
          ownMnemonic: false,
          backendInitialized: true
        };
        mockRequest
          .mockResolvedValueOnce({ type: responseType })
          .mockImplementationOnce((_request, options) => {
            refreshSignal = options?.signal;
            const hung = new Promise(() => {});
            void hung.then(
              () => {
                hungPending = false;
              },
              () => {
                hungPending = false;
              }
            );
            return hung;
          })
          .mockResolvedValueOnce({ type: WalletMessageType.GetStateResponse, state: landed });
        const watched = watch(action);
        await jest.advanceTimersByTimeAsync(3_000);
        expect(watched.isSettled()).toBe(false);
        expect(refreshSignal?.aborted).toBe(true);
        await Promise.resolve();
        expect(hungPending).toBe(true);
        await jest.advanceTimersByTimeAsync(250);
        await expect(watched.outcome).resolves.toBe('synced');
        expect(mockRequest).toHaveBeenCalledTimes(3);
        expect(useWalletStore.getState().status).toBe(WalletStatus.Locked);
        expect(useWalletStore.getState().accounts[0]?.publicKey).toBe('pk-created');
        expect(hungPending).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    it.each(cases)('%s returns synced when the lost refresh rejects Aborted on abort', async (action, responseType) => {
      jest.useFakeTimers();
      try {
        seedReady();
        const landed = {
          status: WalletStatus.Locked,
          accounts: [],
          currentAccount: null,
          networks: [],
          settings: null,
          ownMnemonic: false,
          backendInitialized: true
        };
        mockRequest
          .mockResolvedValueOnce({ type: responseType })
          .mockImplementationOnce((_request, options) => {
            return new Promise((_resolve, reject) => {
              options?.signal?.addEventListener('abort', () => {
                reject(new Error('Aborted'));
              });
            });
          })
          .mockResolvedValueOnce({ type: WalletMessageType.GetStateResponse, state: landed });
        const watched = watch(action);
        await jest.advanceTimersByTimeAsync(3_250);
        await expect(watched.outcome).resolves.toBe('synced');
        expect(mockRequest).toHaveBeenCalledTimes(3);
        expect(useWalletStore.getState().status).toBe(WalletStatus.Locked);
      } finally {
        jest.useRealTimers();
      }
    });

    it.each(cases)(
      '%s resolves pending after two lost refreshes that ignore abort',
      async (action, responseType, requestType) => {
        jest.useFakeTimers();
        try {
          const signals: AbortSignal[] = [];
          const hungSettled: boolean[] = [];
          mockRequest.mockResolvedValueOnce({ type: responseType }).mockImplementation((_request, options) => {
            if (options?.signal) signals.push(options.signal);
            const settled = { current: false };
            hungSettled.push(false);
            const index = hungSettled.length - 1;
            const hung = new Promise(() => {});
            void hung.then(
              () => {
                settled.current = true;
                hungSettled[index] = true;
              },
              () => {
                settled.current = true;
                hungSettled[index] = true;
              }
            );
            return hung;
          });
          const watched = watch(action);
          await jest.advanceTimersByTimeAsync(3_000);
          expect(watched.isSettled()).toBe(false);
          await jest.advanceTimersByTimeAsync(3_250);
          await expect(watched.outcome).resolves.toBe('pending');
          expect(mutationCalls(requestType)).toHaveLength(1);
          expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
          await Promise.resolve();
          expect(hungSettled).toEqual([false, false]);
        } finally {
          jest.useRealTimers();
        }
      }
    );

    it.each(cases)(
      '%s resolves pending after two lost refreshes that reject Aborted',
      async (action, responseType, requestType) => {
        jest.useFakeTimers();
        try {
          const signals: AbortSignal[] = [];
          mockRequest.mockResolvedValueOnce({ type: responseType }).mockImplementation((_request, options) => {
            if (options?.signal) signals.push(options.signal);
            return new Promise((_resolve, reject) => {
              options?.signal?.addEventListener('abort', () => {
                reject(new Error('Aborted'));
              });
            });
          });
          const watched = watch(action);
          await jest.advanceTimersByTimeAsync(3_000);
          expect(watched.isSettled()).toBe(false);
          await jest.advanceTimersByTimeAsync(3_250);
          await expect(watched.outcome).resolves.toBe('pending');
          expect(mutationCalls(requestType)).toHaveLength(1);
          expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
        } finally {
          jest.useRealTimers();
        }
      }
    );

    it.each(cases)(
      '%s resolves pending after eight uninitialized refreshes',
      async (action, responseType, requestType) => {
        jest.useFakeTimers();
        try {
          const accounts = seedReady();
          mockRequest.mockResolvedValueOnce({ type: responseType }).mockResolvedValue({
            type: WalletMessageType.GetStateResponse,
            state: { backendInitialized: false }
          });
          const watched = watch(action);
          await jest.advanceTimersByTimeAsync(9_750);
          expect(watched.isSettled()).toBe(false);
          await jest.advanceTimersByTimeAsync(3_000);
          await expect(watched.outcome).resolves.toBe('pending');
          expect(mutationCalls(requestType)).toHaveLength(1);
          expect(useWalletStore.getState().status).toBe(WalletStatus.Ready);
          expect(useWalletStore.getState().accounts).toBe(accounts);
        } finally {
          jest.useRealTimers();
        }
      }
    );
  });

  describe('revealMnemonic', () => {
    it('returns the mnemonic from the response', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.RevealMnemonicResponse,
        mnemonic: 'twelve words go here'
      });
      const result = await useWalletStore.getState().revealMnemonic('pw');
      expect(result).toBe('twelve words go here');
    });
  });

  describe('signing actions', () => {
    it('signTransaction returns signature as Uint8Array from hex', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.SignTransactionResponse,
        signature: 'deadbeef'
      });
      const result = await useWalletStore.getState().signTransaction('pk', 'inputs');
      expect(result).toBeInstanceOf(Uint8Array);
      expect(Array.from(result)).toEqual([0xde, 0xad, 0xbe, 0xef]);
    });

    it('getAuthSecretKey returns key from response', async () => {
      mockRequest.mockResolvedValueOnce({
        type: WalletMessageType.GetAuthSecretKeyResponse,
        key: 'secret-key-bytes'
      });
      const k = await useWalletStore.getState().getAuthSecretKey('pk');
      expect(k).toBe('secret-key-bytes');
    });
  });

  describe('dApp actions', () => {
    it('getDAppPayload returns payload', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppGetPayloadResponse,
        payload: { foo: 'bar' }
      });
      const p = await useWalletStore.getState().getDAppPayload('id-1');
      expect(p).toEqual({ foo: 'bar' });
    });

    it('confirmDAppPermission sends with confirmed=true and account', async () => {
      mockRequest.mockResolvedValueOnce({ type: MidenMessageType.DAppPermConfirmationResponse });
      await useWalletStore.getState().confirmDAppPermission('id-1', true, 'acc-1', 'AUTO' as any, 1);
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MidenMessageType.DAppPermConfirmationRequest,
          confirmed: true,
          accountPublicKey: 'acc-1'
        })
      );
    });

    it('confirmDAppPermission with confirmed=false sends empty accountPublicKey', async () => {
      mockRequest.mockResolvedValueOnce({ type: MidenMessageType.DAppPermConfirmationResponse });
      await useWalletStore.getState().confirmDAppPermission('id-1', false, 'acc-1', 'AUTO' as any, 1);
      expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({ accountPublicKey: '' }));
    });

    it('confirmDAppSign / confirmDAppPrivateNotes / confirmDAppAssets / confirmDAppImportPrivateNote / confirmDAppConsumableNotes / confirmDAppTransaction send their respective request types', async () => {
      const cases: Array<[string, () => Promise<void>, MidenMessageType]> = [
        [
          'sign',
          () => useWalletStore.getState().confirmDAppSign('id', true),
          MidenMessageType.DAppSignConfirmationResponse
        ],
        [
          'private notes',
          () => useWalletStore.getState().confirmDAppPrivateNotes('id', true),
          MidenMessageType.DAppPrivateNotesConfirmationResponse
        ],
        [
          'assets',
          () => useWalletStore.getState().confirmDAppAssets('id', true),
          MidenMessageType.DAppAssetsConfirmationResponse
        ],
        [
          'import note',
          () => useWalletStore.getState().confirmDAppImportPrivateNote('id', true),
          MidenMessageType.DAppImportPrivateNoteConfirmationResponse
        ],
        [
          'consumable notes',
          () => useWalletStore.getState().confirmDAppConsumableNotes('id', true),
          MidenMessageType.DAppConsumableNotesConfirmationResponse
        ],
        [
          'transaction',
          () => useWalletStore.getState().confirmDAppTransaction('id', true, true),
          MidenMessageType.DAppTransactionConfirmationResponse
        ]
      ];
      for (const [, fn, responseType] of cases) {
        mockRequest.mockResolvedValueOnce({ type: responseType });
        await fn();
      }
      expect(mockRequest).toHaveBeenCalledTimes(cases.length);
    });

    it('getAllDAppSessions returns sessions map', async () => {
      mockRequest.mockResolvedValueOnce({
        type: MidenMessageType.DAppGetAllSessionsResponse,
        sessions: { 'origin.xyz': [] }
      });
      const sessions = await useWalletStore.getState().getAllDAppSessions();
      expect(sessions).toEqual({ 'origin.xyz': [] });
    });

    it('removeDAppSession sends DAppRemoveSessionRequest', async () => {
      mockRequest.mockResolvedValueOnce({ type: MidenMessageType.DAppRemoveSessionResponse });
      await useWalletStore.getState().removeDAppSession('origin.xyz');
      expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({ origin: 'origin.xyz' }));
    });
  });

  describe('UI actions (network, confirmation)', () => {
    it('setSelectedNetworkId / setConfirmation / resetConfirmation', () => {
      useWalletStore.getState().setSelectedNetworkId('n1');
      expect(useWalletStore.getState().selectedNetworkId).toBe('n1');
      useWalletStore.getState().setConfirmation({ id: 'c1' } as any);
      expect(useWalletStore.getState().confirmation?.id).toBe('c1');
      useWalletStore.getState().resetConfirmation();
      expect(useWalletStore.getState().confirmation).toBeNull();
    });
  });

  describe('balance + asset actions', () => {
    it('setBalancesLoading flips the per-account flag', () => {
      useWalletStore.getState().setBalancesLoading('addr-1', true);
      expect(useWalletStore.getState().balancesLoading['addr-1']).toBe(true);
      useWalletStore.getState().setBalancesLoading('addr-1', false);
      expect(useWalletStore.getState().balancesLoading['addr-1']).toBe(false);
    });

    it("clearBalances drops every address's balances, loading flag and last fetch, and nothing else", () => {
      const row = { tokenId: 'asset-1', tokenSlug: 'A', metadata: { decimals: 6, symbol: 'A' } as any, balance: 1 };
      useWalletStore.setState({
        balances: { 'addr-1': [row as any], 'addr-2': [row as any] },
        balancesLoading: { 'addr-1': false, 'addr-2': true },
        balancesLastFetched: { 'addr-1': 1, 'addr-2': 2 },
        balanceReadFailed: { 'addr-1': true, 'addr-2': true },
        balanceRefreshFailed: { 'addr-1': true, 'addr-2': false },
        balanceReadInFlight: { 'addr-1': true, 'addr-2': false },
        assetsMetadata: { 'asset-1': row.metadata },
        tokenPrices: { A: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'market' as const } } as any,
        accounts: [{ publicKey: 'addr-1', name: 'One' } as any]
      });
      const {
        balances,
        balancesLoading,
        balancesLastFetched,
        balanceReadFailed,
        balanceRefreshFailed,
        balanceReadInFlight,
        ...others
      } = useWalletStore.getState();

      useWalletStore.getState().clearBalances();

      const after = useWalletStore.getState();
      expect(after.balances).toEqual({});
      expect(after.balancesLoading).toEqual({});
      expect(after.balancesLastFetched).toEqual({});
      expect(after.balanceReadFailed).toEqual({});
      expect(after.balanceRefreshFailed).toEqual({});
      expect(after.balanceReadInFlight).toEqual({});
      const {
        balances: _b,
        balancesLoading: _l,
        balancesLastFetched: _f,
        balanceReadFailed: _rf,
        balanceRefreshFailed: _rrf,
        balanceReadInFlight: _ri,
        ...othersAfter
      } = after;
      expect(othersAfter).toEqual(others);
      expect(othersAfter.assetsMetadata).toBe(others.assetsMetadata);
      expect(othersAfter.tokenPrices).toBe(others.tokenPrices);
      expect(othersAfter.accounts).toBe(others.accounts);
    });

    it('setAssetsMetadata merges new metadata', () => {
      useWalletStore.getState().setAssetsMetadata({ 'asset-1': { decimals: 6, symbol: 'A' } as any });
      expect(useWalletStore.getState().assetsMetadata['asset-1']).toBeDefined();
    });

    it('fetchAssetMetadata persists metadata when fetch succeeds', async () => {
      const fetchTokenMetadata = require('lib/miden/metadata').fetchTokenMetadata;
      fetchTokenMetadata.mockResolvedValueOnce({ decimals: 8, symbol: 'X' });
      const result = await useWalletStore.getState().fetchAssetMetadata('asset-x');
      expect(result).toEqual({ decimals: 8, symbol: 'X' });
      expect(useWalletStore.getState().assetsMetadata['asset-x']).toEqual({ decimals: 8, symbol: 'X' });
    });

    it('fetchAssetMetadata returns null on fetch error', async () => {
      const fetchTokenMetadata = require('lib/miden/metadata').fetchTokenMetadata;
      fetchTokenMetadata.mockRejectedValueOnce(new Error('rpc down'));
      expect(await useWalletStore.getState().fetchAssetMetadata('asset-y')).toBeNull();
    });
  });

  describe('fiat currency actions', () => {
    it('setSelectedFiatCurrency / setFiatRates / setTokenPrices', () => {
      useWalletStore.getState().setSelectedFiatCurrency('USD' as any);
      expect(useWalletStore.getState().selectedFiatCurrency).toBe('USD');
      useWalletStore.getState().setFiatRates({ usd: 1 });
      expect(useWalletStore.getState().fiatRates).toEqual({ usd: 1 });
      useWalletStore
        .getState()
        .setTokenPrices({ ETH: { price: 3000, change24h: 1, percentageChange24h: 0.1, kind: 'market' as const } });
      expect(useWalletStore.getState().tokenPrices.ETH?.price).toBe(3000);
    });

    it('fetchFiatRates resolves with placeholder rates', async () => {
      useWalletStore.setState({ fiatRatesLoading: false });
      await useWalletStore.getState().fetchFiatRates();
      expect(useWalletStore.getState().fiatRates).toEqual({ usd: 1 });
      expect(useWalletStore.getState().fiatRatesLoading).toBe(false);
    });

    it('fetchFiatRates is a no-op when already loading', async () => {
      useWalletStore.setState({ fiatRatesLoading: true, fiatRates: { usd: 99 } });
      await useWalletStore.getState().fetchFiatRates();
      expect(useWalletStore.getState().fiatRates?.usd).toBe(99);
    });
  });

  // Price helpers read the switch outside React, so a memo keyed on tokenPrices recomputes only when
  // the switch hands it a new object.
  describe('nominal unquoted price switch', () => {
    const prices = { ETH: { price: 3000, change24h: 1, percentageChange24h: 0.1, kind: 'market' as const } };

    beforeEach(() => {
      useWalletStore.getState().setTokenPrices(prices);
    });

    afterEach(() => {
      localStorage.removeItem(NOMINAL_UNQUOTED_PRICE_STORAGE_KEY);
    });

    it('republishes tokenPrices as a new object with the same entries when the switch is toggled', () => {
      setNominalUnquotedPriceSetting(true);
      expect(useWalletStore.getState().tokenPrices).not.toBe(prices);
      expect(useWalletStore.getState().tokenPrices).toEqual(prices);
    });

    it('republishes tokenPrices when another window toggles the switch, and fetches no prices', () => {
      const priceFetch = jest.spyOn(axios, 'get');
      localStorage.setItem(NOMINAL_UNQUOTED_PRICE_STORAGE_KEY, 'on');
      window.dispatchEvent(new StorageEvent('storage', { key: NOMINAL_UNQUOTED_PRICE_STORAGE_KEY, newValue: 'on' }));
      expect(useWalletStore.getState().tokenPrices).not.toBe(prices);
      expect(useWalletStore.getState().tokenPrices).toEqual(prices);
      expect(priceFetch).not.toHaveBeenCalled();
      expect(mockRequest).not.toHaveBeenCalled();
      priceFetch.mockRestore();
    });

    it('keeps tokenPrices identity on a storage event for another key', () => {
      window.dispatchEvent(new StorageEvent('storage', { key: CARD_COLOR_STORAGE_KEY, newValue: 'blue' }));
      expect(useWalletStore.getState().tokenPrices).toBe(prices);
    });
  });

  describe('fetchBalances', () => {
    it('skips while another reader has that address in flight', async () => {
      useWalletStore.setState({ balances: {}, balancesLoading: {} });
      fetchingAddresses.add('addr-1');
      try {
        await useWalletStore.getState().fetchBalances('addr-1', {});
        // No read started, so nothing changed (no-op)
        expect(useWalletStore.getState().balancesLoading['addr-1']).toBeUndefined();
        expect(useWalletStore.getState().balances['addr-1']).toBeUndefined();
      } finally {
        fetchingAddresses.clear();
      }
    });

    describe('a read that resolves after the effective network changed', () => {
      const FAUCET = 'mtst1faucet';
      const faucetMetadata = { name: 'Faucet Token', symbol: 'FCT', decimals: 8 };
      const row = (balance: number) => ({
        tokenId: FAUCET,
        tokenSlug: 'FCT',
        metadata: faucetMetadata,
        balance,
        fiatPrice: 0,
        change24h: 0
      });
      const earlier = [row(1)];
      let started: Promise<FetchBalancesModule.FetchBalancesOptions | undefined>;
      let landRead: (rows: unknown[]) => void = () => {};

      beforeEach(() => {
        __resetFaucetAssetsMetadataForTest();
        useWalletStore.setState({
          balances: { 'addr-1': earlier },
          balancesLoading: {},
          balancesLastFetched: {},
          assetsMetadata: {},
          tokenMetadataOverrides: {}
        });
        let markStarted: (options?: FetchBalancesModule.FetchBalancesOptions) => void = () => {};
        started = new Promise(resolve => {
          markStarted = resolve;
        });
        mockHeldBalanceRead = options => {
          markStarted(options);
          return new Promise(resolve => {
            landRead = resolve;
          });
        };
      });

      afterEach(() => {
        mockHeldBalanceRead = null;
        mockEffectiveNetwork = undefined;
      });

      it("leaves the address's balances as they were, and keeps the metadata the read wrote", async () => {
        const read = useWalletStore.getState().fetchBalances('addr-1', {});
        const options = await started;
        if (!options?.setAssetsMetadata) throw new Error('the read never handed over its options');
        options.setAssetsMetadata({ [FAUCET]: faucetMetadata });
        mockEffectiveNetwork = { name: MIDEN_NETWORK_NAME.DEVNET, rpcUrl: 'https://rpc.devnet.miden.io' };
        landRead([row(7)]);
        await read;

        const state = useWalletStore.getState();
        expect(state.balances['addr-1']).toBe(earlier);
        expect(state.balancesLoading['addr-1']).toBeUndefined();
        expect(state.balancesLastFetched['addr-1']).toBeUndefined();
        expect(state.assetsMetadata[FAUCET]).toEqual(faucetMetadata);
        expect(fetchingAddresses.has('addr-1')).toBe(false);
      });

      it('lands a read on an unchanged network', async () => {
        const read = useWalletStore.getState().fetchBalances('addr-1', {});
        await started;
        landRead([row(7)]);
        await read;

        const state = useWalletStore.getState();
        expect(state.balances['addr-1']).toEqual([row(7)]);
        expect(state.balancesLoading['addr-1']).toBe(false);
      });
    });
  });

  describe('sync + transaction UI actions', () => {
    it('setSyncStatus marks initial sync done when transitioning to false', () => {
      useWalletStore.getState().setSyncStatus(true);
      expect(useWalletStore.getState().isSyncing).toBe(true);
      useWalletStore.getState().setSyncStatus(false);
      expect(useWalletStore.getState().isSyncing).toBe(false);
      expect(useWalletStore.getState().hasCompletedInitialSync).toBe(true);
    });

    it('setLastCompletedTxHash stores and clears the hash', () => {
      useWalletStore.getState().setLastCompletedTxHash('0xabc');
      expect(useWalletStore.getState().lastCompletedTxHash).toBe('0xabc');
      useWalletStore.getState().setLastCompletedTxHash(null);
      expect(useWalletStore.getState().lastCompletedTxHash).toBeNull();
    });
  });

  describe('dApp browser state', () => {
    it('setDappBrowserOpen + setActiveDappSession transition correctly', () => {
      useWalletStore.getState().setActiveDappSession('session-1');
      expect(useWalletStore.getState().activeDappSessionId).toBe('session-1');
      expect(useWalletStore.getState().isDappBrowserOpen).toBe(true);
      useWalletStore.getState().setDappBrowserOpen(false);
      expect(useWalletStore.getState().isDappBrowserOpen).toBe(false);
      expect(useWalletStore.getState().activeDappSessionId).toBeNull();
    });

    it('setDappBrowserOpen(true) preserves existing activeDappSessionId', () => {
      useWalletStore.setState({ activeDappSessionId: 'pre-existing' });
      useWalletStore.getState().setDappBrowserOpen(true);
      expect(useWalletStore.getState().activeDappSessionId).toBe('pre-existing');
    });
  });

  describe('note toast actions', () => {
    beforeEach(() => {
      useWalletStore.setState({
        seenNoteIds: new Set<string>(),
        isNoteToastVisible: false,
        noteToastShownAt: null
      });
    });

    it('checkForNewNotes shows toast when new notes arrive', () => {
      useWalletStore.getState().checkForNewNotes(['n1', 'n2']);
      const state = useWalletStore.getState();
      expect(state.isNoteToastVisible).toBe(true);
      expect(state.seenNoteIds.has('n1')).toBe(true);
      expect(state.seenNoteIds.has('n2')).toBe(true);
    });

    it('checkForNewNotes does not show toast when nothing is new', () => {
      useWalletStore.setState({ seenNoteIds: new Set(['n1']) });
      useWalletStore.getState().checkForNewNotes(['n1']);
      expect(useWalletStore.getState().isNoteToastVisible).toBe(false);
    });

    it('checkForNewNotes records every new note as seen and toasts for a notifiable one', () => {
      useWalletStore.getState().checkForNewNotes(['auto', 'manual'], ['manual']);
      const state = useWalletStore.getState();
      expect(state.isNoteToastVisible).toBe(true);
      expect(state.seenNoteIds.has('auto')).toBe(true);
      expect(state.seenNoteIds.has('manual')).toBe(true);
    });

    it('checkForNewNotes records a new note outside the notifiable set without a toast', () => {
      useWalletStore.getState().checkForNewNotes(['auto'], []);
      const state = useWalletStore.getState();
      expect(state.isNoteToastVisible).toBe(false);
      expect(state.noteToastShownAt).toBeNull();
      expect(state.seenNoteIds.has('auto')).toBe(true);
    });

    it('checkForNewNotes does not toast when the only notifiable id was already seen', () => {
      useWalletStore.setState({ seenNoteIds: new Set(['manual']) });
      useWalletStore.getState().checkForNewNotes(['manual', 'auto'], ['manual']);
      const state = useWalletStore.getState();
      expect(state.isNoteToastVisible).toBe(false);
      expect(state.noteToastShownAt).toBeNull();
      expect(state.seenNoteIds.has('auto')).toBe(true);
    });

    it('dismissNoteToast hides the toast', () => {
      useWalletStore.setState({ isNoteToastVisible: true });
      useWalletStore.getState().dismissNoteToast();
      expect(useWalletStore.getState().isNoteToastVisible).toBe(false);
    });

    it('resetSeenNotes clears the set and visible flag', () => {
      useWalletStore.setState({
        seenNoteIds: new Set(['a']),
        isNoteToastVisible: true,
        noteToastShownAt: 123
      });
      useWalletStore.getState().resetSeenNotes();
      const s = useWalletStore.getState();
      expect(s.seenNoteIds.size).toBe(0);
      expect(s.isNoteToastVisible).toBe(false);
      expect(s.noteToastShownAt).toBeNull();
    });

    it('resetSeenNotes clears stale extension claimable notes', () => {
      useWalletStore
        .getState()
        .setExtensionClaimableNotes([
          { id: 'a', faucetId: 'f', amountBaseUnits: '1', senderAddress: 's', noteType: 'public' } as any
        ]);
      useWalletStore.getState().resetSeenNotes();
      expect(useWalletStore.getState().extensionClaimableNotes).toBeNull();
    });
  });

  describe('extension claimable notes', () => {
    it('setExtensionClaimableNotes replaces the cached note list', () => {
      useWalletStore
        .getState()
        .setExtensionClaimableNotes([
          { id: 'n1', faucetId: 'f', amountBaseUnits: '1', senderAddress: 's', noteType: 'public' } as any
        ]);
      expect(useWalletStore.getState().extensionClaimableNotes).toHaveLength(1);
    });
  });

  describe('fetchBalances action (skip guard)', () => {
    beforeEach(() => {
      useWalletStore.setState({
        balances: {},
        balancesLoading: {},
        balancesLastFetched: {}
      });
    });

    it('skips when the address is already in flight', async () => {
      fetchingAddresses.add('addr-1');
      try {
        const before = useWalletStore.getState().balances['addr-1'];
        await useWalletStore.getState().fetchBalances('addr-1', {});
        expect(useWalletStore.getState().balances['addr-1']).toBe(before);
      } finally {
        fetchingAddresses.clear();
      }
    });
  });

  describe('updateSettings with null initial settings', () => {
    it('uses newSettings directly when current settings is null', async () => {
      mockRequest.mockResolvedValueOnce({ type: WalletMessageType.UpdateSettingsResponse });
      useWalletStore.setState({ settings: null });

      const { updateSettings } = useWalletStore.getState();
      await updateSettings({ contacts: [{ name: 'Alice', address: 'addr1' }] });

      // When settings was null, the new settings should be applied directly
      const state = useWalletStore.getState();
      expect(state.settings?.contacts).toEqual([{ name: 'Alice', address: 'addr1' }]);
    });
  });
});
