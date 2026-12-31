/**
 * Coverage tests for `lib/miden/back/store.ts`.
 * Tests effector store event handlers and helper functions.
 */
import { isLockedError } from 'lib/miden/transaction/helper';
import { WalletAccount, WalletStatus } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import {
  store,
  toFront,
  inited,
  locked,
  unlocked,
  accountsUpdated,
  currentAccountUpdated,
  seedPhraseStatusUpdated,
  settingsUpdated,
  assertInited,
  assertUnlocked,
  isUnlocked,
  withInited,
  withUnlocked,
  StoreState
} from './store';
import type { Vault } from './vault';

jest.mock('lib/miden/back/vault', () => ({
  Vault: {}
}));

/** Runs `fn`, asserts it threw, and returns the thrown value for inspection. */
function captureThrow(fn: () => void): unknown {
  let thrown: unknown;
  let threw = false;
  try {
    fn();
  } catch (err) {
    threw = true;
    thrown = err;
  }
  expect(threw).toBe(true);
  return thrown;
}

describe('back/store', () => {
  beforeEach(() => {
    // Reset store to initial state
    locked();
    // Force inited to false by creating fresh state
  });

  describe('toFront', () => {
    it('extracts only the public-facing fields', () => {
      const state: StoreState = {
        inited: true,
        vault: {} as any,
        status: WalletStatus.Ready,
        accounts: [
          { publicKey: 'pk', name: 'A', isPublic: true, type: 'on-chain' as any, hdIndex: 0, authScheme: 'ecdsa' }
        ],
        networks: [],
        settings: null,
        currentAccount: null,
        ownMnemonic: true
      };
      const front = toFront(state);
      expect(front).not.toHaveProperty('vault');
      expect(front).not.toHaveProperty('inited');
      expect(front.status).toBe(WalletStatus.Ready);
      expect(front.accounts).toHaveLength(1);
    });

    it('preserves guardianOperatorCommitment and guardianSyncStatus', () => {
      const state: StoreState = {
        inited: true,
        vault: {} as any,
        status: WalletStatus.Ready,
        accounts: [
          {
            publicKey: 'pk',
            name: 'A',
            isPublic: true,
            type: WalletType.Guardian,
            hdIndex: 0,
            authScheme: 'ecdsa',
            guardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
            guardianOperatorCommitment: 'abc123',
            guardianSyncStatus: 'in-sync'
          }
        ],
        networks: [],
        settings: null,
        currentAccount: null,
        ownMnemonic: true
      };
      const front = toFront(state);
      expect(front.accounts[0]!.guardianOperatorCommitment).toBe('abc123');
      expect(front.accounts[0]!.guardianSyncStatus).toBe('in-sync');
    });
  });

  describe('inited event', () => {
    it('sets status to Locked when vaultExist is true', () => {
      inited(true);
      const state = store.getState();
      expect(state.inited).toBe(true);
      expect(state.status).toBe(WalletStatus.Locked);
    });

    it('sets status to Idle when vaultExist is false', () => {
      inited(false);
      const state = store.getState();
      expect(state.inited).toBe(true);
      expect(state.status).toBe(WalletStatus.Idle);
    });
  });

  describe('accountsUpdated event', () => {
    it('keeps current account when currentAccount is not provided', () => {
      const mockVault = {} as any;
      const currentAcc = {
        publicKey: 'pk1',
        name: 'Acc1',
        isPublic: true,
        type: 'on-chain' as any,
        hdIndex: 0,
        authScheme: 'ecdsa' as const
      };
      unlocked({
        vault: mockVault,
        accounts: [currentAcc],
        settings: { contacts: [] },
        currentAccount: currentAcc,
        ownMnemonic: true
      });
      // Fire accountsUpdated without providing currentAccount
      (accountsUpdated as any)({
        accounts: [currentAcc, { publicKey: 'pk2', name: 'Acc2', isPublic: false, type: 0, hdIndex: 1 }]
      });
      const state = store.getState();
      // Should keep pk1 since no currentAccount was provided
      expect(state.currentAccount?.publicKey).toBe('pk1');
    });

    it('ignores accountsUpdated when the wallet is locked or vault is null', () => {
      const staleAcc = {
        publicKey: 'pk-stale',
        name: 'Stale',
        isPublic: true,
        type: WalletType.Guardian,
        hdIndex: 0,
        authScheme: 'ecdsa' as const
      };
      locked();

      accountsUpdated({ accounts: [staleAcc], currentAccount: staleAcc });

      const state = store.getState();
      expect(state.status).toBe(WalletStatus.Locked);
      expect(state.vault).toBeNull();
      expect(state.accounts).toEqual([]);
      expect(state.currentAccount).toBeNull();
      expect(toFront(state).accounts).toEqual([]);
      expect(toFront(state).currentAccount).toBeNull();
    });

    it('ignores accountsUpdated when status is not Ready even if vault is non-null', () => {
      const mockVault = {} as any;
      const originalAcc = {
        publicKey: 'pk-orig',
        name: 'Orig',
        isPublic: true,
        type: WalletType.Guardian,
        hdIndex: 0,
        authScheme: 'ecdsa' as const
      };
      const lateAcc = {
        publicKey: 'pk-late',
        name: 'Late',
        isPublic: false,
        type: WalletType.Guardian,
        hdIndex: 1,
        authScheme: 'ecdsa' as const
      };
      unlocked({
        vault: mockVault,
        accounts: [originalAcc],
        settings: { contacts: [] },
        currentAccount: originalAcc,
        ownMnemonic: true
      });
      inited(true);

      accountsUpdated({ accounts: [lateAcc], currentAccount: lateAcc });

      const state = store.getState();
      expect(state.status).toBe(WalletStatus.Locked);
      expect(state.accounts).toEqual([originalAcc]);
      expect(state.currentAccount).toEqual(originalAcc);
    });
  });

  describe('post-unlock reducer guards (currentAccountUpdated, seedPhraseStatusUpdated, settingsUpdated)', () => {
    const makeTestAccount = (suffix: string): WalletAccount => ({
      publicKey: `pk-${suffix}`,
      name: `Acc-${suffix}`,
      isPublic: true,
      type: WalletType.Guardian,
      hdIndex: 0,
      authScheme: 'ecdsa'
    });

    it('publishes a fresh Sepolia review session for each unlock, never the vault or a locked session', () => {
      const currentAccount = makeTestAccount('same');
      const unlock = () =>
        unlocked({
          vault: {} as Vault,
          accounts: [currentAccount],
          settings: { contacts: [] },
          currentAccount,
          ownMnemonic: true
        });
      unlock();
      const first = toFront(store.getState());
      expect(first.unlockId).toBeTruthy();
      expect(first).not.toHaveProperty('vault');
      currentAccountUpdated(currentAccount);
      expect(store.getState().unlockId).toBe(first.unlockId);
      locked();
      expect(toFront(store.getState()).unlockId).toBeUndefined();
      unlock();
      const second = toFront(store.getState());
      expect(second.unlockId).toBeTruthy();
      expect(second.unlockId).not.toBe(first.unlockId);
      inited(true);
      expect(toFront(store.getState()).unlockId).toBeUndefined();
    });

    it('invalidates Sepolia reviews on an account switch via either event, preserving a same-key sync', () => {
      const currentAccount = makeTestAccount('original');
      const other = makeTestAccount('other');
      const accounts = [currentAccount, other];
      unlocked({ vault: {} as Vault, accounts, settings: { contacts: [] }, currentAccount, ownMnemonic: true });
      const first = store.getState().unlockId;
      accountsUpdated({ accounts });
      accountsUpdated({ accounts, currentAccount: { ...currentAccount, name: 'Updated' } });
      expect(toFront(store.getState()).unlockId).toBe(first);
      currentAccountUpdated(other);
      const second = toFront(store.getState()).unlockId;
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);
      accountsUpdated({ accounts, currentAccount });
      const third = toFront(store.getState()).unlockId;
      expect(third).toBeTruthy();
      expect(third).not.toBe(first);
      expect(third).not.toBe(second);
    });

    it('ignores currentAccountUpdated, seedPhraseStatusUpdated, and settingsUpdated when locked or vault is null', () => {
      const staleAcc = makeTestAccount('stale');
      locked();

      currentAccountUpdated(staleAcc);
      seedPhraseStatusUpdated('stored');
      settingsUpdated({ contacts: [{ address: '0x1111111111111111111111111111111111111111', name: 'Stale' }] });

      const state = store.getState();
      expect(state.status).toBe(WalletStatus.Locked);
      expect(state.vault).toBeNull();
      expect(state.currentAccount).toBeNull();
      expect(state.seedPhraseStatus).toBeUndefined();
      expect(state.settings).toBeNull();
      const front = toFront(state);
      expect(front.currentAccount).toBeNull();
      expect(front.seedPhraseStatus).toBeUndefined();
      expect(front.settings).toBeNull();
    });

    it('ignores currentAccountUpdated, seedPhraseStatusUpdated, and settingsUpdated when status is not Ready even if vault is non-null', () => {
      const mockVault = unlocked({
        vault: {} as unknown as Vault,
        accounts: [],
        settings: { contacts: [] },
        currentAccount: makeTestAccount('init'),
        ownMnemonic: true
      }).vault!;
      locked();

      const originalAcc = makeTestAccount('orig');
      const lateAcc = makeTestAccount('late');
      unlocked({
        vault: mockVault,
        accounts: [originalAcc],
        settings: { contacts: [] },
        currentAccount: originalAcc,
        ownMnemonic: true,
        seedPhraseStatus: 'stored'
      });
      inited(true);

      currentAccountUpdated(lateAcc);
      seedPhraseStatusUpdated('removed');
      settingsUpdated({ contacts: [{ address: '0x2222222222222222222222222222222222222222', name: 'Late' }] });

      const state = store.getState();
      expect(state.status).toBe(WalletStatus.Locked);
      expect(state.currentAccount).toEqual(originalAcc);
      expect(state.seedPhraseStatus).toBe('stored');
      expect(state.settings).toEqual({ contacts: [] });
    });

    it('applies currentAccountUpdated, seedPhraseStatusUpdated, and settingsUpdated when isUnlocked(state) is true', () => {
      const originalAcc = makeTestAccount('orig');
      const nextAcc = makeTestAccount('next');
      const nextSettings = {
        contacts: [{ address: '0x3333333333333333333333333333333333333333', name: 'Saved' }]
      };
      unlocked({
        vault: {} as unknown as Vault,
        accounts: [originalAcc, nextAcc],
        settings: { contacts: [] },
        currentAccount: originalAcc,
        ownMnemonic: true,
        seedPhraseStatus: 'stored'
      });

      currentAccountUpdated(nextAcc);
      seedPhraseStatusUpdated('removing');
      settingsUpdated(nextSettings);

      const state = store.getState();
      expect(isUnlocked(state)).toBe(true);
      expect(state.currentAccount).toEqual(nextAcc);
      expect(state.seedPhraseStatus).toBe('removing');
      expect(state.settings).toEqual(nextSettings);
    });
  });

  describe('assertInited', () => {
    it('throws when state is not inited', () => {
      expect(() => assertInited({ inited: false } as StoreState)).toThrow('Not initialized');
    });

    it('does not throw when state is inited', () => {
      expect(() => assertInited({ inited: true } as StoreState)).not.toThrow();
    });
  });

  describe('withInited', () => {
    it('calls factory when store is inited', () => {
      inited(true);
      const result = withInited(state => state.status);
      expect(result).toBe(WalletStatus.Locked);
    });
  });

  describe('assertUnlocked', () => {
    const unlockedState = (): StoreState =>
      ({ inited: true, vault: {} as any, status: WalletStatus.Ready }) as StoreState;

    it('throws when the wallet is inited but LOCKED (no vault)', () => {
      // The whole point: a locked wallet keeps `inited: true`, so an
      // inited-only assert let every `withUnlocked` caller that never touches
      // `vault` keep running after Lock — including the dApp handlers that read
      // private notes and balances straight from the client.
      expect(() => assertUnlocked({ inited: true, vault: null, status: WalletStatus.Locked } as StoreState)).toThrow(
        'Wallet is locked'
      );
    });

    it('throws when a vault is present but the status is not Ready', () => {
      expect(() =>
        assertUnlocked({ inited: true, vault: {} as any, status: WalletStatus.Locked } as StoreState)
      ).toThrow('Wallet is locked');
    });

    it('tags the error so the transaction loop DEFERS instead of failing the tx', () => {
      // `isLockedError` matches either `reason: 'locked'` or the message, and the
      // loop leaves such a tx Queued for retry after unlock (issue #313).
      const thrown = captureThrow(() =>
        assertUnlocked({ inited: true, vault: null, status: WalletStatus.Locked } as StoreState)
      );
      expect((thrown as { reason?: string }).reason).toBe('locked');
      expect(isLockedError(thrown)).toBe(true);
    });

    it('does not throw for a genuinely unlocked state', () => {
      expect(() => assertUnlocked(unlockedState())).not.toThrow();
    });

    it('still throws "Not initialized" first when the store was never inited', () => {
      expect(() => assertUnlocked({ inited: false, vault: null } as StoreState)).toThrow('Not initialized');
    });
  });

  describe('isUnlocked', () => {
    it.each([
      ['not initialized', { inited: false, vault: {} as any, status: WalletStatus.Ready }, false],
      ['Locked with no vault', { inited: true, vault: null, status: WalletStatus.Locked }, false],
      ['Ready with no vault', { inited: true, vault: null, status: WalletStatus.Ready }, false],
      ['Ready with a vault', { inited: true, vault: {} as any, status: WalletStatus.Ready }, true]
    ])('answers %s with %s, false exactly when assertUnlocked throws', (_label, fields, unlocked) => {
      const state = fields as StoreState;
      let threw = false;
      try {
        assertUnlocked(state);
      } catch {
        threw = true;
      }

      expect(isUnlocked(state)).toBe(unlocked);
      expect(threw).toBe(!unlocked);
    });
  });

  describe('withUnlocked', () => {
    it('calls the factory when the store is unlocked', () => {
      const vault = {} as any;
      unlocked({ vault, accounts: [], settings: null as any, currentAccount: null as any, ownMnemonic: false });
      const result = withUnlocked(state => state.status);
      expect(result).toBe(WalletStatus.Ready);
    });

    it('refuses to run the factory once the wallet is locked', () => {
      const vault = {} as any;
      unlocked({ vault, accounts: [], settings: null as any, currentAccount: null as any, ownMnemonic: false });
      locked();
      const factory = jest.fn();
      expect(() => withUnlocked(factory)).toThrow('Wallet is locked');
      expect(factory).not.toHaveBeenCalled();
    });
  });
});
