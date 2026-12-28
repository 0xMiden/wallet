import * as Actions from 'lib/miden/back/actions';
import { shieldBackRouter } from 'lib/miden/back/shield-router';
import { store } from 'lib/miden/back/store';
import { putToStorage } from 'lib/miden/front/storage';
import {
  clearVerifiedStorageFailure,
  getWalletStorageFailure,
  markWalletStorageUnavailable
} from 'lib/miden/storage-health';
import { MidenMessageType } from 'lib/miden/types';
import { WalletMessageType } from 'lib/shared/types';

import { MobileIntercomAdapter } from './mobile-adapter';

// Mock the dependencies
jest.mock('lib/miden/back/transaction-processor', () => ({
  startTransactionProcessing: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('lib/miden/back/actions', () => ({
  init: jest.fn().mockResolvedValue(undefined),
  getFrontState: jest.fn().mockResolvedValue({ accounts: [], settings: {} }),
  registerNewWallet: jest.fn().mockResolvedValue(undefined),
  registerWalletFromHotKey: jest.fn().mockResolvedValue(undefined),
  registerImportedWallet: jest.fn().mockResolvedValue(undefined),
  unlock: jest.fn().mockResolvedValue(undefined),
  lock: jest.fn().mockResolvedValue(undefined),
  createHDAccount: jest.fn().mockResolvedValue(undefined),
  updateCurrentAccount: jest.fn().mockResolvedValue(undefined),
  revealMnemonic: jest.fn().mockResolvedValue('test mnemonic'),
  exportWalletBackupMaterial: jest.fn().mockResolvedValue({
    seedPhrase: 'seed',
    accounts: [],
    midenClientDbContent: 'db',
    importedAccounts: []
  }),
  revealPrivateKey: jest.fn().mockResolvedValue('deadbeef'),
  removeAccount: jest.fn().mockResolvedValue(undefined),
  editAccount: jest.fn().mockResolvedValue(undefined),
  importAccount: jest.fn().mockResolvedValue('mtst1imported-pk'),
  updateSettings: jest.fn().mockResolvedValue(undefined),
  getSpendingLimit: jest.fn().mockResolvedValue({
    accountId: 'account-a',
    limit: '100',
    revision: 'revision-1',
    createdAt: 1,
    updatedAt: 1
  }),
  saveSpendingLimit: jest.fn().mockResolvedValue({
    accountId: 'account-a',
    limit: '90',
    revision: 'revision-2',
    createdAt: 1,
    updatedAt: 2
  }),
  assessOutgoingSpendingLimit: jest.fn().mockResolvedValue(undefined),
  getStrictAuthenticationProtectors: jest.fn().mockResolvedValue({ hardware: true, password: false }),
  verifyStrictActionAuthentication: jest.fn().mockResolvedValue(undefined),
  signTransaction: jest.fn().mockResolvedValue('signature'),
  signWord: jest.fn().mockResolvedValue('word-signature'),
  getAuthSecretKey: jest.fn().mockResolvedValue('secret-key'),
  revealHotKey: jest.fn().mockResolvedValue('hotkey-hex'),
  persistNewHotKey: jest.fn().mockResolvedValue(undefined),
  swapHotKey: jest.fn().mockResolvedValue(undefined),
  importHotKeyPair: jest.fn().mockResolvedValue(undefined),
  setGuardianEndpoint: jest.fn().mockResolvedValue(undefined),
  setGuardianOperatorCommitment: jest.fn().mockResolvedValue(undefined),
  setGuardianSyncStatus: jest.fn().mockResolvedValue(undefined),
  checkGuardianDrift: jest.fn().mockResolvedValue('in-sync'),
  applyUserGuardianEndpoint: jest.fn().mockResolvedValue('applied'),
  getPublicKeyForCommitment: jest.fn().mockResolvedValue('pub-key-commit'),
  getAllDAppSessions: jest.fn().mockResolvedValue([]),
  removeDAppSession: jest.fn().mockResolvedValue([]),
  isDAppEnabled: jest.fn().mockResolvedValue(true),
  processDApp: jest.fn().mockResolvedValue({ result: 'success' })
}));

jest.mock('lib/miden/front/storage', () => ({
  ...jest.requireActual('lib/miden/front/storage'),
  putToStorage: jest.fn()
}));

jest.mock('lib/miden/back/store', () => {
  const mockWatchers: Array<() => void> = [];
  return {
    store: {
      map: jest.fn(() => ({
        watch: jest.fn((callback: () => void) => {
          mockWatchers.push(callback);
          return { unsubscribe: jest.fn() };
        })
      })),
      _triggerWatch: () => mockWatchers.forEach(cb => cb())
    },
    toFront: jest.fn(state => state)
  };
});

const mockBridgeConfigListeners = new Set<() => void>();
let mockBurnerShieldEnabled = false;

jest.mock('lib/remote-config/runtime', () => ({
  ...jest.requireActual('lib/remote-config/runtime'),
  subscribeBridgeConfig: jest.fn((listener: () => void) => {
    mockBridgeConfigListeners.add(listener);
    return () => {
      mockBridgeConfigListeners.delete(listener);
    };
  })
}));

jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual('lib/remote-config/values'),
  isBurnerShieldEnabled: jest.fn(() => mockBurnerShieldEnabled)
}));

describe('MobileIntercomAdapter', () => {
  let adapter: MobileIntercomAdapter;

  beforeEach(() => {
    jest.clearAllMocks();
    mockBridgeConfigListeners.clear();
    mockBurnerShieldEnabled = false;
    // Create a fresh adapter for each test
    adapter = new MobileIntercomAdapter();
  });

  describe('init', () => {
    it('initializes the backend', async () => {
      await adapter.init();

      expect(Actions.init).toHaveBeenCalled();
    });

    it('only initializes once', async () => {
      await adapter.init();
      await adapter.init();

      expect(Actions.init).toHaveBeenCalledTimes(1);
    });

    it('resets shieldBackRouter with clearPersistedSession only on true-to-false toggle', async () => {
      const resetSpy = jest.spyOn(shieldBackRouter, 'resetSession').mockImplementation(() => undefined);
      try {
        mockBurnerShieldEnabled = true;
        await adapter.init();
        expect(resetSpy).not.toHaveBeenCalled();

        mockBurnerShieldEnabled = false;
        for (const listener of mockBridgeConfigListeners) listener();
        expect(resetSpy).toHaveBeenCalledTimes(1);
        expect(resetSpy).toHaveBeenCalledWith({ clearPersistedSession: true });

        resetSpy.mockClear();
        for (const listener of mockBridgeConfigListeners) listener();
        mockBurnerShieldEnabled = true;
        for (const listener of mockBridgeConfigListeners) listener();
        expect(resetSpy).not.toHaveBeenCalled();

        mockBurnerShieldEnabled = false;
        for (const listener of mockBridgeConfigListeners) listener();
        expect(resetSpy).toHaveBeenCalledTimes(1);
        expect(resetSpy).toHaveBeenCalledWith({ clearPersistedSession: true });
      } finally {
        resetSpy.mockRestore();
      }
    });
  });

  describe('request', () => {
    it('handles GetStateRequest', async () => {
      const response = await adapter.request({ type: WalletMessageType.GetStateRequest });

      expect(response).toEqual({
        type: WalletMessageType.GetStateResponse,
        state: { accounts: [], settings: {} }
      });
    });

    it('handles NewWalletRequest (forwarding the picked guardianEndpoint)', async () => {
      const response = await adapter.request({
        type: WalletMessageType.NewWalletRequest,
        walletType: 'on-chain',
        password: 'test123',
        mnemonic: 'word1 word2 word3',
        ownMnemonic: false,
        guardianEndpoint: 'https://guardian.example'
      } as any);

      expect(Actions.registerNewWallet).toHaveBeenCalledWith(
        'on-chain',
        'test123',
        'word1 word2 word3',
        false,
        'https://guardian.example',
        // No mainnet access code in this request.
        undefined
      );
      expect(response).toEqual({ type: WalletMessageType.NewWalletResponse });
    });

    it('handles ImportFromClientRequest', async () => {
      const importedAccounts = [
        { accountId: 'account-id', publicKeyCommitment: 'a1b2', authScheme: 'falcon' as const, secretKeyHex: '0102' }
      ];
      const response = await adapter.request({
        type: WalletMessageType.ImportFromClientRequest,
        password: 'test123',
        mnemonic: 'word1 word2 word3',
        walletAccounts: [],
        importedAccounts
      });

      expect(Actions.registerImportedWallet).toHaveBeenCalledWith('test123', 'word1 word2 word3', [], importedAccounts);
      expect(response).toEqual({ type: WalletMessageType.ImportFromClientResponse });
    });

    it('handles ExportWalletBackupMaterialRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.ExportWalletBackupMaterialRequest,
        password: 'test123'
      } as any);

      expect(Actions.exportWalletBackupMaterial).toHaveBeenCalledWith('test123');
      expect(response).toEqual({
        type: WalletMessageType.ExportWalletBackupMaterialResponse,
        material: { seedPhrase: 'seed', accounts: [], midenClientDbContent: 'db', importedAccounts: [] }
      });
    });

    it('handles UnlockRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.UnlockRequest,
        password: 'test123'
      } as any);

      expect(Actions.unlock).toHaveBeenCalledWith('test123');
      expect(response).toEqual({ type: WalletMessageType.UnlockResponse });
    });

    it('handles LockRequest', async () => {
      const response = await adapter.request({ type: WalletMessageType.LockRequest });

      expect(Actions.lock).toHaveBeenCalled();
      expect(response).toEqual({ type: WalletMessageType.LockResponse });
    });

    it('handles CreateAccountRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.CreateAccountRequest,
        walletType: 'public',
        name: 'Test Account'
      } as any);

      expect(Actions.createHDAccount).toHaveBeenCalledWith('public', 'Test Account');
      expect(response).toEqual({ type: WalletMessageType.CreateAccountResponse });
    });

    it('handles UpdateCurrentAccountRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.UpdateCurrentAccountRequest,
        accountPublicKey: 'pub-key-123'
      } as any);

      expect(Actions.updateCurrentAccount).toHaveBeenCalledWith('pub-key-123');
      expect(response).toEqual({ type: WalletMessageType.UpdateCurrentAccountResponse });
    });

    it('handles RevealMnemonicRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.RevealMnemonicRequest,
        password: 'test123'
      } as any);

      expect(Actions.revealMnemonic).toHaveBeenCalledWith('test123');
      expect(response).toEqual({
        type: WalletMessageType.RevealMnemonicResponse,
        mnemonic: 'test mnemonic'
      });
    });

    it('handles RemoveAccountRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.RemoveAccountRequest,
        accountPublicKey: 'pub-key-123',
        password: 'test123'
      } as any);

      expect(Actions.removeAccount).toHaveBeenCalledWith('pub-key-123', 'test123');
      expect(response).toEqual({ type: WalletMessageType.RemoveAccountResponse });
    });

    it('handles EditAccountRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.EditAccountRequest,
        accountPublicKey: 'pub-key-123',
        name: 'New Name'
      } as any);

      expect(Actions.editAccount).toHaveBeenCalledWith('pub-key-123', 'New Name');
      expect(response).toEqual({ type: WalletMessageType.EditAccountResponse });
    });

    it('handles ImportAccountRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.ImportAccountRequest,
        privateKey: 'private-key-123',
        name: 'Imported'
      } as any);

      expect(Actions.importAccount).toHaveBeenCalledWith('private-key-123', 'Imported');
      expect(response).toEqual({
        type: WalletMessageType.ImportAccountResponse,
        accountPublicKey: 'mtst1imported-pk'
      });
    });

    it('handles RevealPrivateKeyRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.RevealPrivateKeyRequest,
        accountPublicKey: 'pk-commitment',
        password: 'pw'
      } as any);

      expect(Actions.revealPrivateKey).toHaveBeenCalledWith('pk-commitment', 'pw');
      expect(response).toEqual({
        type: WalletMessageType.RevealPrivateKeyResponse,
        privateKey: 'deadbeef'
      });
    });

    it('handles UpdateSettingsRequest', async () => {
      const settings = { theme: 'dark' };
      const response = await adapter.request({
        type: WalletMessageType.UpdateSettingsRequest,
        settings
      } as any);

      expect(Actions.updateSettings).toHaveBeenCalledWith(settings);
      expect(response).toEqual({ type: WalletMessageType.UpdateSettingsResponse });
    });

    it('handles spending-limit get and save requests', async () => {
      const draft = { accountId: 'account-a', limit: '90' };

      const got = await adapter.request({
        type: WalletMessageType.GetSpendingLimitRequest,
        accountId: 'account-a'
      });
      const saved = await adapter.request({
        type: WalletMessageType.SaveSpendingLimitRequest,
        draft,
        observedRevision: 'revision-1',
        strictlyAuthenticated: false
      });

      expect(Actions.getSpendingLimit).toHaveBeenCalledWith('account-a');
      expect(Actions.saveSpendingLimit).toHaveBeenCalledWith(draft, 'revision-1', false);
      expect(got).toMatchObject({
        type: WalletMessageType.GetSpendingLimitResponse,
        configuration: { revision: 'revision-1' }
      });
      expect(saved).toMatchObject({
        type: WalletMessageType.SaveSpendingLimitResponse,
        configuration: { revision: 'revision-2' }
      });
    });

    it('returns an empty preflight response when no spending limit is configured', async () => {
      const response = await adapter.request({
        type: WalletMessageType.AssessSpendingLimitRequest,
        accountId: 'account-a',
        spends: [{ faucetId: 'faucet-a', amount: '20' }]
      });

      expect(Actions.assessOutgoingSpendingLimit).toHaveBeenCalledWith('account-a', [
        { faucetId: 'faucet-a', amount: '20' }
      ]);
      expect(response).toEqual({ type: WalletMessageType.AssessSpendingLimitResponse });
    });

    it('handles strict authentication protector and verification requests', async () => {
      const protectors = await adapter.request({ type: WalletMessageType.GetStrictAuthenticationProtectorsRequest });
      const verified = await adapter.request({
        type: WalletMessageType.VerifyStrictActionAuthenticationRequest,
        credential: '123456',
        purpose: 'remove-device'
      });

      expect(Actions.getStrictAuthenticationProtectors).toHaveBeenCalled();
      expect(Actions.verifyStrictActionAuthentication).toHaveBeenCalledWith('123456', 'remove-device');
      expect(protectors).toEqual({
        type: WalletMessageType.GetStrictAuthenticationProtectorsResponse,
        protectors: { hardware: true, password: false }
      });
      expect(verified).toEqual({ type: WalletMessageType.VerifyStrictActionAuthenticationResponse });
    });

    it('handles SignTransactionRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.SignTransactionRequest,
        publicKey: 'pub-key-123',
        signingInputs: { data: 'test' }
      } as any);

      expect(Actions.signTransaction).toHaveBeenCalledWith('pub-key-123', { data: 'test' });
      expect(response).toEqual({
        type: WalletMessageType.SignTransactionResponse,
        signature: 'signature'
      });
    });

    it('handles GetAuthSecretKeyRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.GetAuthSecretKeyRequest,
        key: 'test-key'
      } as any);

      expect(Actions.getAuthSecretKey).toHaveBeenCalledWith('test-key');
      expect(response).toEqual({
        type: WalletMessageType.GetAuthSecretKeyResponse,
        key: 'secret-key'
      });
    });

    it('handles RevealHotKeyRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.RevealHotKeyRequest,
        accountPublicKey: 'pub-key-123',
        password: 'test123'
      } as any);

      expect(Actions.revealHotKey).toHaveBeenCalledWith('pub-key-123', 'test123');
      expect(response).toEqual({
        type: WalletMessageType.RevealHotKeyResponse,
        keyPairPayload: 'hotkey-hex'
      });
    });

    it('passes both private keys to the shared backend import handler', async () => {
      const keyPairPayload = `${'ab'.repeat(32)}:${'cd'.repeat(32)}`;
      const response = await adapter.request({
        type: WalletMessageType.NewWalletFromHotKeyRequest,
        password: 'pw',
        keyPairPayload,
        guardianEndpoint: 'https://guardian.example.com'
      });
      expect(Actions.registerWalletFromHotKey).toHaveBeenCalledWith(
        'pw',
        keyPairPayload,
        'https://guardian.example.com'
      );
      expect(response).toEqual({ type: WalletMessageType.NewWalletFromHotKeyResponse });
    });

    it('falls back to an empty hot key when none is returned', async () => {
      (Actions.revealHotKey as jest.Mock).mockResolvedValueOnce(null);

      const response = await adapter.request({
        type: WalletMessageType.RevealHotKeyRequest,
        accountPublicKey: 'pub-key-123',
        password: 'test123'
      } as any);

      expect(response).toEqual({
        type: WalletMessageType.RevealHotKeyResponse,
        keyPairPayload: ''
      });
    });

    it('handles SignWordRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.SignWordRequest,
        publicKey: 'pub-key-123',
        wordHex: '0xabc'
      } as any);

      expect(Actions.signWord).toHaveBeenCalledWith('pub-key-123', '0xabc', undefined);
      expect(response).toEqual({
        type: WalletMessageType.SignWordResponse,
        signature: 'word-signature'
      });
    });

    it('passes the recovery transaction ID from SignWordRequest', async () => {
      await adapter.request({
        type: WalletMessageType.SignWordRequest,
        publicKey: 'pub-key-123',
        wordHex: '0xabc',
        transactionId: 'recovery-tx'
      });

      expect(Actions.signWord).toHaveBeenCalledWith('pub-key-123', '0xabc', 'recovery-tx');
    });

    it('passes proposal signing scope through the native SignWordRequest', async () => {
      await adapter.request({
        type: WalletMessageType.SignWordRequest,
        publicKey: 'pub-key-123',
        wordHex: '0xabc',
        transactionId: 'recovery-tx',
        rotationProposal: true
      });

      expect(Actions.signWord).toHaveBeenCalledWith('pub-key-123', '0xabc', 'recovery-tx', true);
    });

    it('handles PersistNewHotKeyRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.PersistNewHotKeyRequest,
        newHotPubKey: 'new-pub',
        newHotCiphertext: 'cipher'
      } as any);

      expect(Actions.persistNewHotKey).toHaveBeenCalledWith('new-pub', 'cipher');
      expect(response).toEqual({ type: WalletMessageType.PersistNewHotKeyResponse });
    });

    it('handles SwapHotKeyRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.SwapHotKeyRequest,
        accountPublicKey: 'pub-key-123',
        newHotPubKey: 'new-pub'
      } as any);

      expect(Actions.swapHotKey).toHaveBeenCalledWith('pub-key-123', 'new-pub', undefined);
      expect(response).toEqual({ type: WalletMessageType.SwapHotKeyResponse });
    });

    it('handles ImportHotKeyPairRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.ImportHotKeyPairRequest,
        accountPublicKey: 'pub-key-123',
        keyPairPayload: 'hot:evm'
      } as any);

      expect(Actions.importHotKeyPair).toHaveBeenCalledWith('pub-key-123', 'hot:evm');
      expect(response).toEqual({ type: WalletMessageType.ImportHotKeyPairResponse });
    });

    it('handles SwapHotKeyRequest with its expectation (#1233)', async () => {
      const response = await adapter.request({
        type: WalletMessageType.SwapHotKeyRequest,
        accountPublicKey: 'pub-key-123',
        newHotPubKey: 'new-pub',
        expectedHotPubKey: 'old-pub'
      } as any);

      expect(Actions.swapHotKey).toHaveBeenCalledWith('pub-key-123', 'new-pub', 'old-pub');
      expect(response).toEqual({ type: WalletMessageType.SwapHotKeyResponse });
    });

    it('handles SetGuardianEndpointRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.SetGuardianEndpointRequest,
        accountPublicKey: 'pub-key-123',
        guardianEndpoint: 'https://guardian.example'
      } as any);

      expect(Actions.setGuardianEndpoint).toHaveBeenCalledWith('pub-key-123', 'https://guardian.example');
      expect(response).toEqual({ type: WalletMessageType.SetGuardianEndpointResponse });
    });

    it('handles SetGuardianOperatorCommitmentRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.SetGuardianOperatorCommitmentRequest,
        accountPublicKey: 'pub-key-123',
        guardianOperatorCommitment: 'commitment-hex'
      } as any);

      expect(Actions.setGuardianOperatorCommitment).toHaveBeenCalledWith('pub-key-123', 'commitment-hex');
      expect(response).toEqual({ type: WalletMessageType.SetGuardianOperatorCommitmentResponse });
    });

    it('handles SetGuardianSyncStatusRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.SetGuardianSyncStatusRequest,
        accountPublicKey: 'pub-key-123',
        guardianSyncStatus: 'needs-user-input'
      } as any);

      expect(Actions.setGuardianSyncStatus).toHaveBeenCalledWith('pub-key-123', 'needs-user-input');
      expect(response).toEqual({ type: WalletMessageType.SetGuardianSyncStatusResponse });
    });

    it('handles CheckGuardianDriftRequest', async () => {
      (Actions.checkGuardianDrift as jest.Mock).mockResolvedValueOnce('needs-user-input');
      const response = await adapter.request({
        type: WalletMessageType.CheckGuardianDriftRequest,
        accountPublicKey: 'pub-key-123'
      } as any);

      expect(Actions.checkGuardianDrift).toHaveBeenCalledWith('pub-key-123');
      expect(response).toEqual({
        type: WalletMessageType.CheckGuardianDriftResponse,
        guardianSyncStatus: 'needs-user-input'
      });
    });

    it('handles ApplyUserGuardianEndpointRequest', async () => {
      (Actions.applyUserGuardianEndpoint as jest.Mock).mockResolvedValueOnce('applied');
      const response = await adapter.request({
        type: WalletMessageType.ApplyUserGuardianEndpointRequest,
        accountPublicKey: 'pub-key-123',
        guardianEndpoint: 'https://mine'
      } as any);

      expect(Actions.applyUserGuardianEndpoint).toHaveBeenCalledWith('pub-key-123', 'https://mine');
      expect(response).toEqual({
        type: WalletMessageType.ApplyUserGuardianEndpointResponse,
        outcome: 'applied'
      });
    });

    it('handles GetPublicKeyForCommitmentRequest', async () => {
      const response = await adapter.request({
        type: WalletMessageType.GetPublicKeyForCommitmentRequest,
        commitment: 'commit-hash'
      } as any);

      expect(Actions.getPublicKeyForCommitment).toHaveBeenCalledWith('commit-hash');
      expect(response).toEqual({
        type: WalletMessageType.GetPublicKeyForCommitmentResponse,
        publicKey: 'pub-key-commit'
      });
    });

    it('handles DAppGetAllSessionsRequest', async () => {
      const response = await adapter.request({
        type: MidenMessageType.DAppGetAllSessionsRequest
      } as any);

      expect(Actions.getAllDAppSessions).toHaveBeenCalled();
      expect(response).toEqual({
        type: MidenMessageType.DAppGetAllSessionsResponse,
        sessions: []
      });
    });

    it('handles DAppRemoveSessionRequest', async () => {
      const response = await adapter.request({
        type: MidenMessageType.DAppRemoveSessionRequest,
        origin: 'https://example.com'
      } as any);

      expect(Actions.removeDAppSession).toHaveBeenCalledWith('https://example.com');
      expect(response).toEqual({
        type: MidenMessageType.DAppRemoveSessionResponse,
        sessions: []
      });
    });

    it('handles PageRequest PING', async () => {
      const response = await adapter.request({
        type: MidenMessageType.PageRequest,
        origin: 'https://example.com',
        payload: 'PING'
      } as any);

      expect(response).toEqual({
        type: MidenMessageType.PageResponse,
        payload: 'PONG'
      });
    });

    it('handles PageRequest with dApp payload', async () => {
      const response = await adapter.request({
        type: MidenMessageType.PageRequest,
        origin: 'https://example.com',
        payload: { method: 'test' }
      } as any);

      expect(Actions.processDApp).toHaveBeenCalledWith('https://example.com', { method: 'test' }, undefined);
      expect(response).toEqual({
        type: MidenMessageType.PageResponse,
        payload: { result: 'success' }
      });
    });

    it('handles PageRequest when dApp is disabled', async () => {
      (Actions.isDAppEnabled as jest.Mock).mockResolvedValueOnce(false);

      const response = await adapter.request({
        type: MidenMessageType.PageRequest,
        origin: 'https://example.com',
        payload: { method: 'test' }
      } as any);

      expect(response).toBeUndefined();
    });

    it('handles unknown request type', async () => {
      const consoleSpy = jest.spyOn(console, 'warn').mockImplementation();

      const response = await adapter.request({ type: 'UNKNOWN_TYPE' } as any);

      expect(response).toBeUndefined();
      expect(consoleSpy).toHaveBeenCalledWith('MobileIntercomAdapter: Unknown request type', 'UNKNOWN_TYPE');

      consoleSpy.mockRestore();
    });

    it('auto-initializes on first request', async () => {
      await adapter.request({ type: WalletMessageType.GetStateRequest });

      expect(Actions.init).toHaveBeenCalled();
    });
  });

  describe('subscribe', () => {
    it('broadcasts a volatile storage failure when the disk refuses its marker', async () => {
      await Promise.all([adapter.init(), adapter.init()]);
      const callback = jest.fn();
      adapter.subscribe(callback);
      jest.mocked(putToStorage).mockRejectedValueOnce(new DOMException('No space left', 'QuotaExceededError'));

      await markWalletStorageUnavailable();
      const failure = await getWalletStorageFailure();
      try {
        expect(failure).toEqual(expect.any(String));
        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith({ type: WalletMessageType.StateUpdated });
      } finally {
        if (failure) await clearVerifiedStorageFailure(failure);
      }
    });

    it('adds a subscriber and calls it on state changes', async () => {
      await adapter.init();
      const callback = jest.fn();

      adapter.subscribe(callback);

      // Trigger a state change via the mock
      (store as any)._triggerWatch();

      expect(callback).toHaveBeenCalledWith({ type: WalletMessageType.StateUpdated });
    });

    it('returns unsubscribe function that removes subscriber', async () => {
      await adapter.init();
      const callback = jest.fn();

      const unsubscribe = adapter.subscribe(callback);
      unsubscribe();

      // Trigger a state change
      (store as any)._triggerWatch();

      // Callback should not be called after unsubscribe
      expect(callback).not.toHaveBeenCalled();
    });

    it('handles errors in subscriber callbacks', async () => {
      await adapter.init();
      const errorCallback = jest.fn(() => {
        throw new Error('Callback error');
      });
      const normalCallback = jest.fn();
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();

      adapter.subscribe(errorCallback);
      adapter.subscribe(normalCallback);

      // Trigger a state change
      (store as any)._triggerWatch();

      expect(consoleSpy).toHaveBeenCalledWith('MobileIntercomAdapter: Error in subscriber callback', expect.any(Error));
      // Normal callback should still be called
      expect(normalCallback).toHaveBeenCalled();

      consoleSpy.mockRestore();
    });
  });
});

describe('getMobileIntercomAdapter', () => {
  it('returns a singleton instance', () => {
    // Reset the module to clear the singleton
    jest.resetModules();

    // Re-import to get fresh module
    const { getMobileIntercomAdapter: getAdapter } = require('./mobile-adapter');

    const adapter1 = getAdapter();
    const adapter2 = getAdapter();

    expect(adapter1).toBe(adapter2);
  });
});
