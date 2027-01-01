import type { WalletAccount } from 'lib/shared/types';
import { snapshotCrashDiagnostics } from 'lib/telemetry/crash-diagnostics';
import { WalletType } from 'screens/onboarding/types';

import { clearGuardianCache, getOrCreateMultisigService, type GuardianAccountProvider } from './guardian-manager';
import { annotateServiceAccountReadOutcome } from '../sdk/service-account-read-error';
import { WasmClientPoisonedError } from '../sdk/wasm-client-poison';

const mockAccountRead = jest.fn(async () => ({ id: () => ({ toString: () => 'sdk-account' }) }));
const mockSignerRead = jest.fn(async (): Promise<string | undefined> => 'commitment');
const mockServiceLoad = jest.fn(async () => ({ guardianEndpoint: 'https://guardian.invalid' }));
const hold = {};
let mockLockEviction: Promise<never> | undefined;

jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: { getAccount: () => mockAccountRead() }
}));
jest.mock('../sdk/miden-client', () => ({
  withWasmClientLock: async <T>(body: (held: object) => Promise<T>, options?: { onEvicted?: () => void }) => {
    if (!mockLockEviction) return body(hold);
    const running = body(hold);
    running.catch(() => {});
    const aborted = mockLockEviction.catch(error => {
      options?.onEvicted?.();
      throw error;
    });
    return Promise.race([running, aborted]);
  },
  assertWasmHoldCurrent: () => {}
}));
jest.mock('../sdk/helpers', () => ({
  canonicalWalletAccountId: (id: string) => id,
  sameWalletAccountId: (left: string, right: string) => left === right
}));
const mockSignerSet = jest.fn((): string[] => []);
jest.mock('../guardian/account', () => ({
  getSignerCommitmentsFromAccount: () => mockSignerSet(),
  findOwnSignerCommitment: () => mockSignerRead(),
  resolveGuardianEndpoint: () => 'https://guardian.invalid'
}));
jest.mock('lib/miden/guardian', () => ({ MultisigService: { init: () => mockServiceLoad() } }));
const mockSigningCommitment = jest.fn(async (_publicKeyHex: string) => 'ab'.repeat(32));
jest.mock('lib/secure-hot-key/commitment', () => ({
  ...jest.requireActual('lib/secure-hot-key/commitment'),
  commitmentFromPublicKeyHex: (publicKeyHex: string) => mockSigningCommitment(publicKeyHex)
}));

const account: WalletAccount = {
  publicKey: 'private-account',
  name: 'Local account',
  isPublic: false,
  type: WalletType.Guardian,
  hdIndex: 0,
  hotPublicKey: 'private-hot-key',
  authScheme: 'ecdsa'
};
const providerFor = (accounts: WalletAccount[]): GuardianAccountProvider => ({
  getAccounts: async () => accounts,
  getPublicKeyForCommitment: async () => 'private-key',
  signWord: async () => 'private-signature'
});
const privateFailure = () =>
  new Error(
    'unclassified account private-account note 0xabcdef1234 amount 987654321 https://private-boundary.example/path'
  );

beforeEach(() => {
  clearGuardianCache();
  jest.clearAllMocks();
  mockLockEviction = undefined;
});

it('names a provider read rejection without replacing its Error', async () => {
  const error = privateFailure();
  const provider = {
    ...providerFor([account]),
    getAccounts: async (): Promise<WalletAccount[]> => {
      throw error;
    }
  };
  await expect(getOrCreateMultisigService(account.publicKey, provider)).rejects.toBe(error);
  expect(snapshotCrashDiagnostics(error)).toEqual({ proposalStep: 'service_select' });
});

const accountGuards: Array<[string, WalletAccount[]]> = [
  ['missing account', []],
  ['wrong account type', [{ ...account, type: WalletType.OnChain }]]
];

it.each(accountGuards)('names the exact account guard for %s', async (_label, accounts) => {
  const error: unknown = await getOrCreateMultisigService(account.publicKey, providerFor(accounts)).catch(
    value => value
  );
  expect(error).toBeInstanceOf(Error);
  expect(snapshotCrashDiagnostics(error)).toEqual({
    proposalStep: 'service_select',
    proposalGuard: 'account_not_guardian'
  });
  expect(mockServiceLoad).not.toHaveBeenCalled();
});

it('names only the exact missing-hot-key guard', async () => {
  const error: unknown = await getOrCreateMultisigService(
    account.publicKey,
    providerFor([{ ...account, hotPublicKey: undefined }])
  ).catch(value => value);
  expect(error).toBeInstanceOf(Error);
  expect(snapshotCrashDiagnostics(error)).toEqual({ proposalStep: 'service_select', proposalGuard: 'hot_key_missing' });
  expect(mockAccountRead).not.toHaveBeenCalled();
});

it('names the missing-hot-key guard at the signer read when no on-chain signer holds the hot key', async () => {
  mockSignerRead.mockResolvedValueOnce(undefined);
  const error: unknown = await getOrCreateMultisigService(account.publicKey, providerFor([account])).catch(
    value => value
  );
  expect(error).toBeInstanceOf(Error);
  expect(snapshotCrashDiagnostics(error)).toEqual({
    proposalStep: 'service_signer_read',
    proposalGuard: 'hot_key_missing'
  });
  expect(mockServiceLoad).not.toHaveBeenCalled();
});

it.each(['service_account_read', 'service_signer_read', 'service_load'])(
  'keeps the original rejection at %s',
  async step => {
    const error = privateFailure();
    const boundary =
      step === 'service_account_read'
        ? mockAccountRead
        : step === 'service_signer_read'
          ? mockSignerRead
          : mockServiceLoad;
    boundary.mockRejectedValueOnce(error);
    await expect(getOrCreateMultisigService(account.publicKey, providerFor([account]))).rejects.toBe(error);
    expect(snapshotCrashDiagnostics(error)).toEqual(
      step === 'service_account_read'
        ? { proposalStep: step, serviceAccountReadOutcome: 'read_rejected' }
        : { proposalStep: step }
    );
  }
);

it('names missing_local at service_account_read when local storage returns no account', async () => {
  mockAccountRead.mockResolvedValueOnce(null as never);
  const error: unknown = await getOrCreateMultisigService(account.publicKey, providerFor([account])).catch(
    value => value
  );
  expect(error).toBeInstanceOf(Error);
  expect(snapshotCrashDiagnostics(error)).toEqual({
    proposalStep: 'service_account_read',
    serviceAccountReadOutcome: 'missing_local'
  });
  expect(mockServiceLoad).not.toHaveBeenCalled();
});

it('names storage_unavailable when service_account_read rejects with WalletStorageUnavailableError', async () => {
  const error = Object.assign(new Error('Wallet storage unavailable'), { name: 'WalletStorageUnavailableError' });
  mockAccountRead.mockRejectedValueOnce(error);
  await expect(getOrCreateMultisigService(account.publicKey, providerFor([account]))).rejects.toBe(error);
  expect(snapshotCrashDiagnostics(error)).toEqual({
    proposalStep: 'service_account_read',
    serviceAccountReadOutcome: 'storage_unavailable'
  });
  expect(mockServiceLoad).not.toHaveBeenCalled();
});

it.each(['wasm_trap', 'client_terminated', 'storage_stalled'] as const)(
  'preserves closed offscreen outcome %s at service_account_read without replacing the plain Error',
  async outcome => {
    const error = new Error(`Offscreen call 'getAccount' failed: ${outcome}`);
    annotateServiceAccountReadOutcome(error, outcome);
    mockAccountRead.mockRejectedValueOnce(error);
    await expect(getOrCreateMultisigService(account.publicKey, providerFor([account]))).rejects.toBe(error);
    expect(error.name).toBe('Error');
    expect(snapshotCrashDiagnostics(error)).toEqual({
      proposalStep: 'service_account_read',
      serviceAccountReadOutcome: outcome
    });
    expect(mockServiceLoad).not.toHaveBeenCalled();
  }
);

it('records lock_evicted on inline lock eviction while service_account_read is pending', async () => {
  const eviction = new WasmClientPoisonedError('watchdog');
  let evict!: (err: unknown) => void;
  let markEntered!: () => void;
  const entered = new Promise<void>(resolve => {
    markEntered = resolve;
  });
  mockLockEviction = new Promise<never>((_resolve, reject) => {
    evict = reject;
  });
  mockAccountRead.mockImplementationOnce(() => {
    markEntered();
    return new Promise(() => {});
  });
  const pending = getOrCreateMultisigService(account.publicKey, providerFor([account]));
  await entered;
  evict(eviction);
  await expect(pending).rejects.toBe(eviction);
  expect(snapshotCrashDiagnostics(eviction)).toEqual({
    proposalStep: 'service_account_read',
    serviceAccountReadOutcome: 'lock_evicted'
  });
  expect(mockServiceLoad).not.toHaveBeenCalled();
});

it.each(['resolve', 'reject'] as const)(
  'records lock_evicted when getAccount settles (%s) in the same turn as inline lock eviction',
  async settlement => {
    const eviction = new WasmClientPoisonedError('watchdog');
    let evict!: (err: unknown) => void;
    let resolveRead!: (value: { id: () => { toString: () => 'sdk-account' } }) => void;
    let rejectRead!: (err: unknown) => void;
    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => {
      markEntered = resolve;
    });
    mockLockEviction = new Promise<never>((_resolve, reject) => {
      evict = reject;
    });
    mockAccountRead.mockImplementationOnce(() => {
      markEntered();
      return new Promise((resolve, reject) => {
        resolveRead = resolve;
        rejectRead = reject;
      });
    });
    const pending = getOrCreateMultisigService(account.publicKey, providerFor([account]));
    await entered;
    evict(eviction);
    if (settlement === 'resolve') resolveRead({ id: () => ({ toString: () => 'sdk-account' }) });
    else rejectRead(privateFailure());
    await expect(pending).rejects.toBe(eviction);
    expect(snapshotCrashDiagnostics(eviction)).toEqual({
      proposalStep: 'service_account_read',
      serviceAccountReadOutcome: 'lock_evicted'
    });
    expect(mockServiceLoad).not.toHaveBeenCalled();
  }
);

it('does not misattribute post-read inline lock eviction during service_signer_read to service_account_read', async () => {
  const eviction = new WasmClientPoisonedError('watchdog');
  let evict!: (err: unknown) => void;
  mockLockEviction = new Promise<never>((_resolve, reject) => {
    evict = reject;
  });
  mockSignerRead.mockImplementationOnce(async () => {
    evict(eviction);
    return new Promise<string | undefined>(() => {});
  });
  await expect(getOrCreateMultisigService(account.publicKey, providerFor([account]))).rejects.toBe(eviction);
  expect(snapshotCrashDiagnostics(eviction)).toEqual({});
  expect(mockServiceLoad).not.toHaveBeenCalled();
});

it('annotates direct WasmClientPoisonedError rejections from getAccount as lock_evicted', async () => {
  const error = new WasmClientPoisonedError('watchdog');
  mockAccountRead.mockRejectedValueOnce(error);
  await expect(getOrCreateMultisigService(account.publicKey, providerFor([account]))).rejects.toBe(error);
  expect(snapshotCrashDiagnostics(error)).toEqual({
    proposalStep: 'service_account_read',
    serviceAccountReadOutcome: 'lock_evicted'
  });
  expect(mockServiceLoad).not.toHaveBeenCalled();
});

it('does not infer a local guard from an unrelated load error message', async () => {
  const error = new Error('Account is not a Guardian account; hotPublicKey missing private-account');
  mockServiceLoad.mockRejectedValueOnce(error);
  await expect(getOrCreateMultisigService(account.publicKey, providerFor([account]))).rejects.toBe(error);
  expect(snapshotCrashDiagnostics(error)).toEqual({ proposalStep: 'service_load' });
});

it('names the hot signer facts on a Guardian authentication refusal while loading, and keeps them on the service', async () => {
  mockSignerSet.mockReturnValue(['0x' + 'cd'.repeat(32), 'ef'.repeat(32)]);
  const refusal = Object.assign(privateFailure(), {
    name: 'GuardianHttpError',
    status: 401,
    code: 'authentication_failed'
  });
  mockServiceLoad.mockRejectedValueOnce(refusal);
  const rotating = { ...account, requiresHotKeyRotation: true };
  await expect(getOrCreateMultisigService(account.publicKey, providerFor([rotating]))).rejects.toBe(refusal);
  expect(snapshotCrashDiagnostics(refusal)).toEqual({
    proposalStep: 'service_load',
    guardianSignerInSet: 'no',
    guardianSigningKey: 'hot',
    hotKeyRotationPending: 'yes'
  });
  expect(mockSigningCommitment).toHaveBeenCalledWith('private-hot-key');
  mockSignerSet.mockReturnValue(['ab'.repeat(32)]);
  const loaded = await getOrCreateMultisigService(account.publicKey, providerFor([account]));
  expect(loaded.authFacts).toEqual({
    guardianSignerInSet: 'yes',
    guardianSigningKey: 'hot',
    hotKeyRotationPending: 'no'
  });
});

it('reuses a cached service after a successful load', async () => {
  const provider = providerFor([account]);
  const first = await getOrCreateMultisigService(account.publicKey, provider);
  const cached = await getOrCreateMultisigService(account.publicKey, provider);
  expect(cached).toBe(first);
  expect(mockServiceLoad).toHaveBeenCalledTimes(1);
});
