/**
 * Coverage for getOrCreateMultisigService + isGuardianAccount + cache helpers.
 * Every external dependency (MultisigService, WASM client, storage) is stubbed
 * so these tests stay deterministic and don't touch real SDK/wasm.
 */

import { WalletType } from 'screens/onboarding/types';

// The real (dependency-free) poison module — guardian-manager reads the client
// generation from it, so a test can simulate a lock recovery by bumping it.
import {
  clearGuardianCache,
  clearGuardianServiceFor,
  getOrCreateMultisigService,
  guardianClaimedNotesReader,
  HotKeySignerMissingError,
  isGuardianAccount,
  isHotKeySignerMissingError,
  type GuardianAccountProvider
} from './guardian-manager';
import { bumpWasmClientGeneration, WASM_LOCK_SYNC_WATCHDOG_MS } from '../sdk/wasm-client-poison';

const mockFindOwnSignerCommitment = jest.fn();
jest.mock('../guardian/account', () => ({
  getSignerCommitmentsFromAccount: () => [],
  findOwnSignerCommitment: (...args: unknown[]) => mockFindOwnSignerCommitment(...args),
  // Mirror the real resolver: the per-account endpoint, else the default.
  resolveGuardianEndpoint: (acc: { guardianEndpoint?: string }) =>
    acc.guardianEndpoint || 'https://default.guardian.test'
}));

const mockGetAccount = jest.fn();
const mockGetMidenClient = jest.fn(async (..._args: unknown[]) => ({ getAccount: mockGetAccount }));
// The slice-2 offscreen client proxy reads getAccount through the `lib/...` alias
// of miden-client, which jest mocks separately from the relative specifier below;
// delegate the alias to the same mock so the proxy's flag-off passthrough hits it.
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
// A sentinel hold, so `assertWasmHoldCurrent` can be asserted on rather than merely
// tolerated: the guard's whole job is to run between the account read and every read
// derived from it, and a mock that dropped the argument could not tell whether it did.
const TEST_HOLD = { label: 'test-hold' };
// Set by the one test that needs the watchdog to land during the account read, so
// the guard has something real to refuse. A jest.fn() that never throws can only
// answer "was it called", which a guard moved to a useless place would also
// satisfy; this makes the refusal itself observable.
let currentWasmHold: object | null = TEST_HOLD;
const mockAssertWasmHoldCurrent = jest.fn((...args: unknown[]) => {
  const [hold, where] = args;
  if (currentWasmHold === hold) return;
  const { WasmClientPoisonedError } = jest.requireActual('../sdk/wasm-client-poison');
  throw new WasmClientPoisonedError('watchdog', new Error(`operation abandoned ${String(where)}`));
});
const mockRetireWasmClientForUnheldTrap = jest.fn();
let mockCanonicalWalletAccountId: ((id: string) => string) | undefined;
jest.mock('../sdk/helpers', () => {
  const actual = jest.requireActual('../sdk/helpers');
  return {
    ...actual,
    canonicalWalletAccountId: (id: string) =>
      mockCanonicalWalletAccountId ? mockCanonicalWalletAccountId(id) : actual.canonicalWalletAccountId(id)
  };
});
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: (...args: unknown[]) => mockGetMidenClient(...args),
  withWasmClientLock: async <T>(fn: (hold: unknown) => Promise<T>) => fn(TEST_HOLD),
  assertWasmHoldCurrent: (...args: unknown[]) => mockAssertWasmHoldCurrent(...args),
  retireWasmClientForUnheldTrap: (...args: unknown[]) => mockRetireWasmClientForUnheldTrap(...args)
}));

const mockMultisigServiceInit = jest.fn();
jest.mock('lib/miden/guardian', () => ({
  MultisigService: {
    init: (...args: unknown[]) => mockMultisigServiceInit(...args)
  }
}));

jest.mock('lib/miden-chain/constants', () => ({
  DEFAULT_GUARDIAN_ENDPOINT: 'https://default.guardian.test'
}));

jest.mock('lib/settings/constants', () => ({}));

const GUARDIAN_PK = 'guardian-pk';
const OTHER_PK = 'other-pk';
const HOT_PK = 'hot-pk-hex';

const guardianAccount = {
  publicKey: GUARDIAN_PK,
  type: WalletType.Guardian,
  name: 'Guardian',
  hdIndex: 0,
  // Phase 4: WalletAccount carries the hot pubkey directly; getOrCreateMultisigService
  // reads it and throws if missing.
  hotPublicKey: HOT_PK
};
const onChainAccount = { publicKey: OTHER_PK, type: WalletType.OnChain, name: 'Public', hdIndex: 1 };

const makeProvider = (accounts: unknown[]): GuardianAccountProvider => ({
  getAccounts: jest.fn(async () => accounts as never),
  getPublicKeyForCommitment: jest.fn(async () => 'pk-for-commitment'),
  signWord: jest.fn(async () => 'signature')
});

describe('guardian-manager', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // clearAllMocks keeps queued once-values, so a test that fails early would
    // hand its unconsumed services to the next one.
    mockMultisigServiceInit.mockReset();
    clearGuardianCache();
    currentWasmHold = TEST_HOLD;
    // The on-chain form can carry a 0x prefix; the service gets it exactly once.
    mockFindOwnSignerCommitment.mockResolvedValue('0xabc');
    mockGetAccount.mockResolvedValue({ id: () => ({ toString: () => 'acc-id' }) });
  });

  describe('getOrCreateMultisigService', () => {
    it('creates, caches, and returns a MultisigService for a Guardian account', async () => {
      const service = { guardianEndpoint: 'https://default.guardian.test', tag: 'first' };
      mockMultisigServiceInit.mockResolvedValueOnce(service);
      const provider = makeProvider([guardianAccount]);

      const result = await getOrCreateMultisigService(GUARDIAN_PK, provider);

      expect(result).toBe(service);
      // The publicKey arg comes from WalletAccount.hotPublicKey, prefixed with `0x`, and the
      // commitment is the signer that key commits to, found by membership.
      expect(mockFindOwnSignerCommitment).toHaveBeenCalledWith(expect.anything(), HOT_PK);
      expect(mockMultisigServiceInit).toHaveBeenCalledWith(
        expect.anything(),
        `0x${HOT_PK}`,
        '0xabc',
        provider.signWord,
        // The resolved per-account endpoint is now passed through to init.
        'https://default.guardian.test',
        // As are the init's lock options - `init`'s hold is the one that parks.
        { label: 'guardian-service-init' }
      );
      // Second call for the same account returns the cached instance without
      // re-initializing the service.
      mockMultisigServiceInit.mockClear();
      const second = await getOrCreateMultisigService(GUARDIAN_PK, provider);
      expect(second).toBe(service);
      expect(mockMultisigServiceInit).not.toHaveBeenCalled();
    });

    it('keeps the cached service when the account names no endpoint on the cache-drift re-check', async () => {
      // First call seeds the cache with a service pinned to the default endpoint.
      const service = { guardianEndpoint: 'https://default.guardian.test', tag: 'cached' };
      mockMultisigServiceInit.mockResolvedValueOnce(service);
      const provider = makeProvider([guardianAccount]);
      await getOrCreateMultisigService(GUARDIAN_PK, provider);

      // Second call: the account still names no guardianEndpoint, so the
      // re-check resolves the same default via the `|| DEFAULT_GUARDIAN_ENDPOINT`
      // fallback and the cached instance stays valid.
      mockMultisigServiceInit.mockClear();

      const second = await getOrCreateMultisigService(GUARDIAN_PK, provider);

      expect(second).toBe(service);
      expect(mockMultisigServiceInit).not.toHaveBeenCalled();
    });

    it("evicts the cached service and reinitializes when the account's guardianEndpoint drifts", async () => {
      const firstService = { guardianEndpoint: 'https://default.guardian.test', tag: 'first' };
      const secondService = { guardianEndpoint: 'https://new.guardian.test', tag: 'second' };
      mockMultisigServiceInit.mockResolvedValueOnce(firstService).mockResolvedValueOnce(secondService);
      const provider = makeProvider([guardianAccount]);

      await getOrCreateMultisigService(GUARDIAN_PK, provider);
      // User switched guardian - the account's own field now names a new operator.
      (provider.getAccounts as jest.Mock).mockResolvedValueOnce([
        { ...guardianAccount, guardianEndpoint: 'https://new.guardian.test' }
      ]);

      const result = await getOrCreateMultisigService(GUARDIAN_PK, provider);

      expect(result).toBe(secondService);
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(2);
    });

    it('uses the per-account guardianEndpoint (multi-account isolation)', async () => {
      // Two Guardian accounts on different operators must not collide: each
      // binds to its own field regardless of any other account's endpoint.
      const service = { guardianEndpoint: 'https://per-account.guardian', tag: 'isolated' };
      mockMultisigServiceInit.mockResolvedValueOnce(service);
      const provider = makeProvider([{ ...guardianAccount, guardianEndpoint: 'https://per-account.guardian' }]);

      const result = await getOrCreateMultisigService(GUARDIAN_PK, provider);

      expect(result).toBe(service);
      expect(mockMultisigServiceInit).toHaveBeenCalledWith(
        expect.anything(),
        `0x${HOT_PK}`,
        '0xabc',
        provider.signWord,
        'https://per-account.guardian',
        // The init's own labelled lock options reach it too: its hold - the client build
        // plus the guardian `load()` - is the longer of the two the build takes, so leaving
        // it unlabelled and on the default backstop was what made `boundAtSyncCeiling`
        // not do what its docstring said.
        { label: 'guardian-service-init' }
      );
    });

    it('coalesces concurrent service initialization for the same account', async () => {
      const service = { guardianEndpoint: 'https://default.guardian.test', tag: 'shared' };
      let resolveInit!: (value: unknown) => void;
      mockMultisigServiceInit.mockReturnValueOnce(
        new Promise(resolve => {
          resolveInit = resolve;
        })
      );
      const provider = makeProvider([guardianAccount]);

      const first = getOrCreateMultisigService(GUARDIAN_PK, provider);
      const second = getOrCreateMultisigService(GUARDIAN_PK, provider);

      await new Promise(resolve => setTimeout(resolve, 0));

      expect(provider.getAccounts).toHaveBeenCalledTimes(1);
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(1);

      resolveInit(service);
      await expect(Promise.all([first, second])).resolves.toEqual([service, service]);
    });

    // Coalescing is per ceiling: the hold is inside the init, so whichever caller started the
    // build would pick the ceiling for every caller that joined it.
    it("a pipeline caller arriving during the idle loop's build runs its own init at the default ceiling", async () => {
      const service = { guardianEndpoint: 'https://default.guardian.test', tag: 'shared' };
      let resolveInit!: (value: unknown) => void;
      mockMultisigServiceInit
        .mockReturnValueOnce(
          new Promise(resolve => {
            resolveInit = resolve;
          })
        )
        .mockResolvedValueOnce(service);
      const provider = makeProvider([guardianAccount]);

      const idleLoop = getOrCreateMultisigService(GUARDIAN_PK, provider, true);
      const pipeline = getOrCreateMultisigService(GUARDIAN_PK, provider);

      await new Promise(resolve => setTimeout(resolve, 0));

      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(2);
      expect(mockMultisigServiceInit.mock.calls[0][5]).toEqual({
        watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
        label: 'guardian-service-init'
      });
      expect(mockMultisigServiceInit.mock.calls[1][5]).toEqual({ label: 'guardian-service-init' });

      resolveInit(service);
      await expect(Promise.all([idleLoop, pipeline])).resolves.toEqual([service, service]);
    });

    it('bounds the service init at the sync ceiling only for the idle loop, and labels it either way', async () => {
      const provider = makeProvider([guardianAccount]);
      mockMultisigServiceInit.mockResolvedValue({ guardianEndpoint: 'https://default.guardian.test' });

      await getOrCreateMultisigService(GUARDIAN_PK, provider, true);
      expect(mockMultisigServiceInit).toHaveBeenLastCalledWith(
        expect.anything(),
        `0x${HOT_PK}`,
        '0xabc',
        provider.signWord,
        'https://default.guardian.test',
        { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'guardian-service-init' }
      );

      clearGuardianCache();
      await getOrCreateMultisigService(GUARDIAN_PK, provider);
      expect(mockMultisigServiceInit).toHaveBeenLastCalledWith(
        expect.anything(),
        `0x${HOT_PK}`,
        '0xabc',
        provider.signWord,
        'https://default.guardian.test',
        { label: 'guardian-service-init' }
      );
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(2);
    });

    // Issue #775: lock recovery replaces the WASM client under a cached service.
    // The service holds the SDK `Account` handle it was built from, so after a
    // recovery every call it makes throws — and the guardian sync would keep
    // using it every ~3s until a reload, turning a transparent recovery into a
    // permanently broken guardian account.
    it('rebuilds a cached service after a WASM lock recovery replaced the client', async () => {
      const stale = { guardianEndpoint: 'https://default.guardian.test', tag: 'pre-recovery' };
      const fresh = { guardianEndpoint: 'https://default.guardian.test', tag: 'post-recovery' };
      mockMultisigServiceInit.mockResolvedValueOnce(stale).mockResolvedValueOnce(fresh);
      const provider = makeProvider([guardianAccount]);

      expect(await getOrCreateMultisigService(GUARDIAN_PK, provider)).toBe(stale);

      bumpWasmClientGeneration();

      // Nothing about the endpoint or hot key drifted — only the client did.
      expect(await getOrCreateMultisigService(GUARDIAN_PK, provider)).toBe(fresh);
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(2);
    });

    it('does not cache a service whose client was replaced while it was initializing', async () => {
      const midInit = { guardianEndpoint: 'https://default.guardian.test', tag: 'built-on-dead-client' };
      const rebuilt = { guardianEndpoint: 'https://default.guardian.test', tag: 'rebuilt' };
      let resolveInit!: (value: unknown) => void;
      mockMultisigServiceInit
        .mockReturnValueOnce(
          new Promise(resolve => {
            resolveInit = resolve;
          })
        )
        .mockResolvedValueOnce(rebuilt);
      const provider = makeProvider([guardianAccount]);

      const inflight = getOrCreateMultisigService(GUARDIAN_PK, provider);
      await new Promise(resolve => setTimeout(resolve, 0));
      // Recovery lands while the init is still in flight, so the service it is
      // about to resolve is already bound to the dead client.
      bumpWasmClientGeneration();
      resolveInit(midInit);
      // Its own caller still gets it — and fails on its next WASM call, exactly
      // as every other in-flight user of that client does.
      expect(await inflight).toBe(midInit);

      expect(await getOrCreateMultisigService(GUARDIAN_PK, provider)).toBe(rebuilt);
    });

    it('does not coalesce a post-recovery caller onto an init started before the recovery', async () => {
      const preRecovery = { guardianEndpoint: 'https://default.guardian.test', tag: 'pre' };
      const postRecovery = { guardianEndpoint: 'https://default.guardian.test', tag: 'post' };
      let resolveFirst!: (value: unknown) => void;
      mockMultisigServiceInit
        .mockReturnValueOnce(
          new Promise(resolve => {
            resolveFirst = resolve;
          })
        )
        .mockResolvedValueOnce(postRecovery);
      const provider = makeProvider([guardianAccount]);

      const first = getOrCreateMultisigService(GUARDIAN_PK, provider);
      await new Promise(resolve => setTimeout(resolve, 0));
      bumpWasmClientGeneration();

      // The next guardian tick must start its own init rather than adopting the
      // one already building on the client that just died.
      const second = getOrCreateMultisigService(GUARDIAN_PK, provider);
      resolveFirst(preRecovery);

      expect(await first).toBe(preRecovery);
      expect(await second).toBe(postRecovery);
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(2);
    });

    it('throws when the account is not of type Guardian', async () => {
      const provider = makeProvider([onChainAccount]);

      await expect(getOrCreateMultisigService(OTHER_PK, provider)).rejects.toThrow('Account is not a Guardian account');
    });

    it('throws loudly when a Guardian account is missing its hot pubkey', async () => {
      // A Guardian record without hotPublicKey is a pre-migration/half-written
      // state — fail rather than silently bind to a missing signer.
      const { hotPublicKey, ...noHotKey } = guardianAccount;
      void hotPublicKey;
      const provider = makeProvider([noHotKey]);

      await expect(getOrCreateMultisigService(GUARDIAN_PK, provider)).rejects.toThrow('missing hotPublicKey');
    });

    it('throws when the public key is unknown to the provider', async () => {
      const provider = makeProvider([guardianAccount]);

      await expect(getOrCreateMultisigService('missing-pk', provider)).rejects.toThrow(
        'Account is not a Guardian account'
      );
    });

    it('refuses to build a service when no on-chain signer holds the device hot key', async () => {
      mockFindOwnSignerCommitment.mockResolvedValueOnce(undefined);
      const provider = makeProvider([guardianAccount]);

      const build = getOrCreateMultisigService(GUARDIAN_PK, provider);
      await expect(build).rejects.toBeInstanceOf(HotKeySignerMissingError);
      await expect(build).rejects.toThrow(
        `Guardian account ${GUARDIAN_PK}: no on-chain signer holds this device's hot key`
      );
      expect(mockMultisigServiceInit).not.toHaveBeenCalled();
    });

    it('recognizes a missing hot signer by name after intercom serialization', () => {
      expect(isHotKeySignerMissingError({ name: 'HotKeySignerMissingError' })).toBe(true);
      expect(isHotKeySignerMissingError(new Error('missing signer'))).toBe(false);
      expect(isHotKeySignerMissingError(null)).toBe(false);
      expect(isHotKeySignerMissingError('HotKeySignerMissingError')).toBe(false);
    });

    it('throws when the SDK has no record of the account', async () => {
      mockGetAccount.mockResolvedValueOnce(null);
      const provider = makeProvider([guardianAccount]);

      await expect(getOrCreateMultisigService(GUARDIAN_PK, provider)).rejects.toThrow(
        'Account not found in local storage'
      );
    });

    /**
     * The account read and the signer-details read are ONE hold, with a liveness
     * re-check between them.
     *
     * They used to be two: the account came back from one hold, the hold released,
     * and `getSignerDetailsFromAccount` then read through a handle borrowed from a
     * client the mutex had already handed on. The re-check is what makes the single
     * hold worth having - without it the merge only narrows the window instead of
     * closing it.
     *
     * Asserted by REFUSAL, not by "the guard was called": the signer read must not
     * happen, and the failure must arrive as poison so the caller treats it as an
     * abandoned operation rather than a missing account.
     */
    it('refuses the signer-details read when the account read was evicted', async () => {
      mockGetAccount.mockImplementationOnce(async () => {
        currentWasmHold = null;
        return { id: () => ({ toString: () => 'acc-id' }) };
      });
      const provider = makeProvider([guardianAccount]);

      await expect(getOrCreateMultisigService(GUARDIAN_PK, provider)).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(mockFindOwnSignerCommitment).not.toHaveBeenCalled();
      expect(mockMultisigServiceInit).not.toHaveBeenCalled();
    });

    /**
     * And the await AFTER it, which one re-check does not cover. The signer read is itself a
     * WASM call, so an eviction landing while it runs leaves the `id()` read below borrowing a
     * handle the mutex has already handed on. Dormant only while that callee's body stays
     * synchronous, which is exactly why it needs a case: a guard whose safety rests on a callee
     * not growing an await is one edit from being wrong, and nothing would have caught it.
     */
    it('refuses the build when the eviction lands during the signer read', async () => {
      mockFindOwnSignerCommitment.mockImplementationOnce(async () => {
        currentWasmHold = null;
        return 'abc';
      });
      const provider = makeProvider([guardianAccount]);

      await expect(getOrCreateMultisigService(GUARDIAN_PK, provider)).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      // Unlike the case above, the signer read DID happen. What must not happen is the build.
      expect(mockFindOwnSignerCommitment).toHaveBeenCalled();
      expect(mockMultisigServiceInit).not.toHaveBeenCalled();
    });
  });

  describe('isGuardianAccount', () => {
    it('returns true for a Guardian-typed account', async () => {
      const provider = makeProvider([guardianAccount, onChainAccount]);

      await expect(isGuardianAccount(GUARDIAN_PK, provider)).resolves.toBe(true);
    });

    it('matches a dApp-supplied bare address against the stored composite publicKey', async () => {
      // Regression: dApp/adapter txs arrive with the bare bech32 address, but
      // WalletAccount.publicKey is a composite `<address>_<suffix>`. A raw `===`
      // missed → the Guardian account was misrouted through the non-guardian path
      // (no co-signature → on-chain AUTH_UNAUTHORIZED). Must resolve to guardian.
      const compositeGuardian = { ...guardianAccount, publicKey: 'mtst1qabc_qr7suffix' };
      const provider = makeProvider([compositeGuardian, onChainAccount]);

      await expect(isGuardianAccount('mtst1qabc', provider)).resolves.toBe(true);
    });

    it('returns false for a non-Guardian account', async () => {
      const provider = makeProvider([guardianAccount, onChainAccount]);

      await expect(isGuardianAccount(OTHER_PK, provider)).resolves.toBe(false);
    });

    it('returns false for an unknown public key', async () => {
      const provider = makeProvider([guardianAccount]);

      await expect(isGuardianAccount('ghost', provider)).resolves.toBe(false);
    });
  });

  describe('guardianClaimedNotesReader', () => {
    it('returns skip for non-Guardian accounts, missing accounts, and throwing getAccounts without initializing a service', async () => {
      const warmNotes = jest.fn(async () => new Set(['abcd']));
      mockMultisigServiceInit.mockResolvedValueOnce({
        guardianEndpoint: 'https://default.guardian.test',
        notesClaimedByAccount: warmNotes
      });
      await getOrCreateMultisigService(GUARDIAN_PK, makeProvider([guardianAccount]));
      mockMultisigServiceInit.mockClear();

      await expect(guardianClaimedNotesReader(makeProvider([onChainAccount]))(OTHER_PK)).resolves.toBe('skip');
      await expect(guardianClaimedNotesReader(makeProvider([guardianAccount]))('missing')).resolves.toBe('skip');
      const throwingProvider: GuardianAccountProvider = {
        ...makeProvider([]),
        getAccounts: jest.fn(async () => {
          throw new Error('accounts unavailable');
        })
      };
      await expect(guardianClaimedNotesReader(throwingProvider)(GUARDIAN_PK)).resolves.toBe('skip');
      expect(throwingProvider.getAccounts).toHaveBeenCalledTimes(1);
      expect(warmNotes).not.toHaveBeenCalled();
      expect(mockMultisigServiceInit).not.toHaveBeenCalled();
    });

    it('returns skip without calling getAccounts or initializing when the cache is cold, or when hotPublicKey/cache mismatches', async () => {
      const coldProvider = makeProvider([guardianAccount]);
      await expect(guardianClaimedNotesReader(coldProvider)(GUARDIAN_PK)).resolves.toBe('skip');
      expect(coldProvider.getAccounts).not.toHaveBeenCalled();
      expect(mockMultisigServiceInit).not.toHaveBeenCalled();

      const notesClaimedByAccount = jest.fn(async () => new Set(['abcd']));
      mockMultisigServiceInit.mockResolvedValueOnce({
        guardianEndpoint: 'https://default.guardian.test',
        notesClaimedByAccount
      });
      await getOrCreateMultisigService(GUARDIAN_PK, makeProvider([guardianAccount]));
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(1);

      await expect(
        guardianClaimedNotesReader(makeProvider([{ ...guardianAccount, hotPublicKey: undefined }]))(GUARDIAN_PK)
      ).resolves.toBe('skip');
      await expect(
        guardianClaimedNotesReader(makeProvider([{ ...guardianAccount, guardianEndpoint: 'https://other.test' }]))(
          GUARDIAN_PK
        )
      ).resolves.toBe('skip');
      await expect(
        guardianClaimedNotesReader(makeProvider([{ ...guardianAccount, hotPublicKey: 'rotated-hot-pk' }]))(GUARDIAN_PK)
      ).resolves.toBe('skip');
      bumpWasmClientGeneration();
      await expect(guardianClaimedNotesReader(makeProvider([guardianAccount]))(GUARDIAN_PK)).resolves.toBe('skip');
      expect(notesClaimedByAccount).not.toHaveBeenCalled();
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(1);
    });

    it('uses the immutable cached endpoint and skips uncached or blank ids before calling getAccounts when warm', async () => {
      const notesClaimedByAccount = jest.fn(async () => new Set(['abcd']));
      const service = {
        guardianEndpoint: 'https://default.guardian.test',
        notesClaimedByAccount
      };
      mockMultisigServiceInit.mockResolvedValueOnce(service);
      await getOrCreateMultisigService(GUARDIAN_PK, makeProvider([guardianAccount]));

      service.guardianEndpoint = 'https://other.test';
      await expect(
        guardianClaimedNotesReader(makeProvider([{ ...guardianAccount, guardianEndpoint: 'https://other.test' }]))(
          GUARDIAN_PK
        )
      ).resolves.toBe('skip');
      expect(notesClaimedByAccount).not.toHaveBeenCalled();

      const siblingProvider = makeProvider([guardianAccount, onChainAccount]);
      await expect(guardianClaimedNotesReader(siblingProvider)(OTHER_PK)).resolves.toBe('skip');
      await expect(guardianClaimedNotesReader(siblingProvider)('')).resolves.toBe('skip');
      await expect(guardianClaimedNotesReader(siblingProvider)('   ')).resolves.toBe('skip');
      await expect(guardianClaimedNotesReader(siblingProvider)(' _tag1')).resolves.toBe('skip');
      expect(siblingProvider.getAccounts).not.toHaveBeenCalled();
    });

    it('reads canonical claimed notes from a matching cached service using bare-address matching', async () => {
      const claimed = new Set(['abcd']);
      const notesClaimedByAccount = jest.fn(async () => claimed);
      const compositeGuardian = { ...guardianAccount, publicKey: 'mtst1qabc_qr7suffix' };
      mockMultisigServiceInit.mockResolvedValueOnce({
        guardianEndpoint: 'https://default.guardian.test',
        notesClaimedByAccount
      });
      await getOrCreateMultisigService(compositeGuardian.publicKey, makeProvider([compositeGuardian]));

      const result = await guardianClaimedNotesReader(makeProvider([compositeGuardian]))('mtst1qabc');

      expect(result).toBe(claimed);
      expect(notesClaimedByAccount).toHaveBeenCalledTimes(1);
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(1);
    });

    it('returns undefined when notesClaimedByAccount throws or returns undefined', async () => {
      mockMultisigServiceInit.mockResolvedValueOnce({
        guardianEndpoint: 'https://default.guardian.test',
        notesClaimedByAccount: jest.fn(async () => {
          throw new Error('guardian offline');
        })
      });
      await getOrCreateMultisigService(GUARDIAN_PK, makeProvider([guardianAccount]));
      await expect(guardianClaimedNotesReader(makeProvider([guardianAccount]))(GUARDIAN_PK)).resolves.toBeUndefined();

      clearGuardianCache();
      mockMultisigServiceInit.mockResolvedValueOnce({
        guardianEndpoint: 'https://default.guardian.test',
        notesClaimedByAccount: jest.fn(async () => undefined)
      });
      await getOrCreateMultisigService(GUARDIAN_PK, makeProvider([guardianAccount]));
      await expect(guardianClaimedNotesReader(makeProvider([guardianAccount]))(GUARDIAN_PK)).resolves.toBeUndefined();
    });

    it('coalesces overlapping reads per cached entry, clears on settle, and isolates cache invalidations', async () => {
      const compositeGuardian = { ...guardianAccount, publicKey: 'mtst1qabc_qr7suffix' };
      const provider = makeProvider([compositeGuardian]);
      let resolveFirst: (value: ReadonlySet<string>) => void = () => {};
      const firstClaimed = new Set(['abcd']);
      const secondClaimed = new Set(['ef01']);
      const firstNotes = jest
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<ReadonlySet<string>>(resolve => {
              resolveFirst = resolve;
            })
        )
        .mockResolvedValueOnce(secondClaimed);
      mockMultisigServiceInit.mockResolvedValueOnce({
        guardianEndpoint: 'https://default.guardian.test',
        notesClaimedByAccount: firstNotes
      });
      await getOrCreateMultisigService(compositeGuardian.publicKey, provider);

      const pendingBare = guardianClaimedNotesReader(provider)('mtst1qabc');
      const pendingComposite = guardianClaimedNotesReader(provider)(compositeGuardian.publicKey);
      await Promise.resolve();
      await Promise.resolve();
      resolveFirst(firstClaimed);
      await expect(Promise.all([pendingBare, pendingComposite])).resolves.toEqual([firstClaimed, firstClaimed]);
      expect(firstNotes).toHaveBeenCalledTimes(1);

      await expect(guardianClaimedNotesReader(provider)('mtst1qabc')).resolves.toBe(secondClaimed);
      expect(firstNotes).toHaveBeenCalledTimes(2);

      let resolveStale: (value: ReadonlySet<string>) => void = () => {};
      const staleNotes = jest.fn(
        () =>
          new Promise<ReadonlySet<string>>(resolve => {
            resolveStale = resolve;
          })
      );
      const freshClaimed = new Set(['9999']);
      const freshNotes = jest.fn(async () => freshClaimed);
      clearGuardianCache();
      mockMultisigServiceInit.mockResolvedValueOnce({
        guardianEndpoint: 'https://default.guardian.test',
        notesClaimedByAccount: staleNotes
      });
      await getOrCreateMultisigService(compositeGuardian.publicKey, provider);
      const stalePending = guardianClaimedNotesReader(provider)('mtst1qabc');
      await Promise.resolve();
      clearGuardianServiceFor(compositeGuardian.publicKey);
      mockMultisigServiceInit.mockResolvedValueOnce({
        guardianEndpoint: 'https://default.guardian.test',
        notesClaimedByAccount: freshNotes
      });
      await getOrCreateMultisigService(compositeGuardian.publicKey, provider);
      await expect(guardianClaimedNotesReader(provider)('mtst1qabc')).resolves.toBe(freshClaimed);
      expect(freshNotes).toHaveBeenCalledTimes(1);
      resolveStale(new Set(['stale']));
      await stalePending;

      let resolveCleared: (value: ReadonlySet<string>) => void = () => {};
      const clearedNotes = jest.fn(
        () =>
          new Promise<ReadonlySet<string>>(resolve => {
            resolveCleared = resolve;
          })
      );
      clearGuardianCache();
      mockMultisigServiceInit.mockResolvedValueOnce({
        guardianEndpoint: 'https://default.guardian.test',
        notesClaimedByAccount: clearedNotes
      });
      await getOrCreateMultisigService(compositeGuardian.publicKey, provider);
      const clearedPending = guardianClaimedNotesReader(provider)('mtst1qabc');
      await Promise.resolve();
      clearGuardianCache();
      await expect(guardianClaimedNotesReader(provider)('mtst1qabc')).resolves.toBe('skip');
      resolveCleared(new Set(['old']));
      await clearedPending;
    });

    it('retires the realm client on unheld WASM traps in canonicalWalletAccountId and skips plain errors', async () => {
      const notesClaimedByAccount = jest.fn(async () => new Set(['abcd']));
      mockMultisigServiceInit.mockResolvedValueOnce({
        guardianEndpoint: 'https://default.guardian.test',
        notesClaimedByAccount
      });
      const provider = makeProvider([guardianAccount]);
      await getOrCreateMultisigService(GUARDIAN_PK, provider);

      const trapError = new WebAssembly.RuntimeError('synthetic trap');
      mockCanonicalWalletAccountId = () => {
        throw trapError;
      };
      try {
        await expect(guardianClaimedNotesReader(provider)(GUARDIAN_PK)).resolves.toBe('skip');
      } finally {
        mockCanonicalWalletAccountId = undefined;
      }
      expect(mockRetireWasmClientForUnheldTrap).toHaveBeenCalledWith(trapError);
      expect(notesClaimedByAccount).not.toHaveBeenCalled();

      mockRetireWasmClientForUnheldTrap.mockClear();
      mockCanonicalWalletAccountId = () => {
        throw new Error('synthetic non-trap');
      };
      try {
        await expect(guardianClaimedNotesReader(provider)(GUARDIAN_PK)).resolves.toBe('skip');
      } finally {
        mockCanonicalWalletAccountId = undefined;
      }
      expect(mockRetireWasmClientForUnheldTrap).not.toHaveBeenCalled();
      expect(notesClaimedByAccount).not.toHaveBeenCalled();
    });
  });

  describe('cache helpers', () => {
    it('clearGuardianServiceFor drops only the matching entry', async () => {
      const svcA = { guardianEndpoint: 'https://default.guardian.test', id: 'A' };
      const svcB = { guardianEndpoint: 'https://default.guardian.test', id: 'B' };
      mockMultisigServiceInit.mockResolvedValueOnce(svcA).mockResolvedValueOnce(svcB);
      const providerA = makeProvider([{ ...guardianAccount, publicKey: 'A' }]);
      const providerB = makeProvider([{ ...guardianAccount, publicKey: 'B' }]);

      await getOrCreateMultisigService('A', providerA);
      await getOrCreateMultisigService('B', providerB);

      clearGuardianServiceFor('A');

      // B is still cached; A must reinitialize.
      mockMultisigServiceInit.mockClear();
      await getOrCreateMultisigService('B', providerB);
      expect(mockMultisigServiceInit).not.toHaveBeenCalled();

      mockMultisigServiceInit.mockResolvedValueOnce({ guardianEndpoint: 'https://default.guardian.test', id: 'A2' });
      await getOrCreateMultisigService('A', providerA);
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(1);
    });

    // F-067: callers reach the cache with both the bare dApp id and the stored
    // composite, and both must land on one init and one cached service.
    it('coalesces concurrent lookups under both spellings onto one init', async () => {
      const provider = makeProvider([{ ...guardianAccount, publicKey: 'acc-1_suffix' }]);
      let resolveInit!: (value: unknown) => void;
      mockMultisigServiceInit.mockReturnValueOnce(
        new Promise(resolve => {
          resolveInit = resolve;
        })
      );

      const bare = getOrCreateMultisigService('acc-1', provider);
      const stored = getOrCreateMultisigService('acc-1_suffix', provider);
      await new Promise(resolve => setTimeout(resolve, 0));
      const service = { guardianEndpoint: 'https://default.guardian.test', id: 'one' };
      resolveInit(service);

      await expect(Promise.all([bare, stored])).resolves.toEqual([service, service]);
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(1);
    });

    it('reuses the service cached under the other spelling', async () => {
      const provider = makeProvider([{ ...guardianAccount, publicKey: 'acc-1_suffix' }]);
      const service = { guardianEndpoint: 'https://default.guardian.test', id: 'one' };
      mockMultisigServiceInit.mockResolvedValueOnce(service);

      await getOrCreateMultisigService('acc-1', provider);
      expect(await getOrCreateMultisigService('acc-1_suffix', provider)).toBe(service);
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['the same spelling', 'acc-1'],
      ['the other spelling', 'acc-1_suffix']
    ])('clearGuardianServiceFor under %s drops the cached service', async (_label, clearId) => {
      const provider = makeProvider([{ ...guardianAccount, publicKey: 'acc-1_suffix' }]);
      mockMultisigServiceInit
        .mockResolvedValueOnce({ guardianEndpoint: 'https://default.guardian.test', id: 'first' })
        .mockResolvedValueOnce({ guardianEndpoint: 'https://default.guardian.test', id: 'second' });
      await getOrCreateMultisigService('acc-1', provider);

      clearGuardianServiceFor(clearId);

      expect(await getOrCreateMultisigService('acc-1', provider)).toMatchObject({ id: 'second' });
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(2);
    });

    it('clearGuardianServiceFor drops an in-flight init under the other spelling', async () => {
      const provider = makeProvider([{ ...guardianAccount, publicKey: 'acc-1_suffix' }]);
      let resolveFirst!: (value: unknown) => void;
      mockMultisigServiceInit
        .mockReturnValueOnce(
          new Promise(resolve => {
            resolveFirst = resolve;
          })
        )
        .mockResolvedValueOnce({ guardianEndpoint: 'https://default.guardian.test', id: 'fresh' });

      const first = getOrCreateMultisigService('acc-1', provider);
      await new Promise(resolve => setTimeout(resolve, 0));
      clearGuardianServiceFor('acc-1_suffix');

      const second = getOrCreateMultisigService('acc-1', provider);
      resolveFirst({ guardianEndpoint: 'https://default.guardian.test', id: 'stale' });

      expect(await first).toMatchObject({ id: 'stale' });
      expect(await second).toMatchObject({ id: 'fresh' });
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(2);
    });

    // F-062: deleting the in-flight entry does not stop its initializer, which
    // would otherwise write the cleared account back into the cache on settle.
    it.each([
      ['clearGuardianServiceFor, same spelling', () => clearGuardianServiceFor('acc-1')],
      ['clearGuardianServiceFor, other spelling', () => clearGuardianServiceFor('acc-1_suffix')],
      ['clearGuardianCache', () => clearGuardianCache()]
    ])('an init that settles after %s does not repopulate the cache', async (_label, clear) => {
      const provider = makeProvider([{ ...guardianAccount, publicKey: 'acc-1_suffix' }]);
      let resolveFirst!: (value: unknown) => void;
      mockMultisigServiceInit
        .mockReturnValueOnce(
          new Promise(resolve => {
            resolveFirst = resolve;
          })
        )
        .mockResolvedValueOnce({ guardianEndpoint: 'https://default.guardian.test', id: 'fresh' });

      const first = getOrCreateMultisigService('acc-1', provider);
      await new Promise(resolve => setTimeout(resolve, 0));
      clear();
      resolveFirst({ guardianEndpoint: 'https://default.guardian.test', id: 'stale' });
      // Its own caller still gets the service it was waiting for.
      expect(await first).toMatchObject({ id: 'stale' });

      expect(await getOrCreateMultisigService('acc-1', provider)).toMatchObject({ id: 'fresh' });
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(2);
    });

    it("an init in flight across another account's clear is still cached", async () => {
      const providerB = makeProvider([{ ...guardianAccount, publicKey: 'B' }]);
      let resolveB!: (value: unknown) => void;
      mockMultisigServiceInit.mockReturnValueOnce(
        new Promise(resolve => {
          resolveB = resolve;
        })
      );

      const pendingB = getOrCreateMultisigService('B', providerB);
      await new Promise(resolve => setTimeout(resolve, 0));
      clearGuardianServiceFor('A');
      resolveB({ guardianEndpoint: 'https://default.guardian.test', id: 'B' });
      await pendingB;

      mockMultisigServiceInit.mockClear();
      expect(await getOrCreateMultisigService('B', providerB)).toMatchObject({ id: 'B' });
      expect(mockMultisigServiceInit).not.toHaveBeenCalled();
    });

    it('clearGuardianCache wipes every entry', async () => {
      mockMultisigServiceInit
        .mockResolvedValueOnce({ guardianEndpoint: 'https://default.guardian.test' })
        .mockResolvedValueOnce({ guardianEndpoint: 'https://default.guardian.test' });
      const providerA = makeProvider([{ ...guardianAccount, publicKey: 'A' }]);
      const providerB = makeProvider([{ ...guardianAccount, publicKey: 'B' }]);

      await getOrCreateMultisigService('A', providerA);
      await getOrCreateMultisigService('B', providerB);

      clearGuardianCache();

      mockMultisigServiceInit.mockClear();
      mockMultisigServiceInit
        .mockResolvedValueOnce({ guardianEndpoint: 'https://default.guardian.test' })
        .mockResolvedValueOnce({ guardianEndpoint: 'https://default.guardian.test' });

      await getOrCreateMultisigService('A', providerA);
      await getOrCreateMultisigService('B', providerB);
      expect(mockMultisigServiceInit).toHaveBeenCalledTimes(2);
    });
  });
});
