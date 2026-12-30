/**
 * Gap-coverage tests for `lib/miden/back/vault.ts`.
 *
 * Focused on branches not exercised by `vault.test.ts`:
 *   - instance `signWord`
 *   - instance `getPublicKeyForCommitment` (success + error)
 *   - `concatAccount` duplicate-publicKey throw via `createHDAccount`
 *   - `pickFreshAccountName` walking past template collisions
 *   - `tryHardwareUnlock` success path (returns a Vault)
 */

import { DAPP_SIGN_RULE } from 'lib/miden/dapp-sign-rule';
import * as Passworder from 'lib/miden/passworder';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';
import { WalletType } from 'screens/onboarding/types';

import { PublicError } from './defaults';
import { encryptAndSaveMany, getPlain, savePlain } from './safe-storage';
import { Vault } from './vault';

// Nearly every test here seeds a real vault, which runs the production PBKDF2
// key derivation (~10.3M SHA-256 iterations). Each test passes comfortably in
// isolation, but under full-suite CPU contention on CI the derivation can push
// a single test past Jest's 5s default, intermittently failing the coverage
// job. Raise the per-test ceiling for this crypto-heavy file so a slow-but-
// healthy run doesn't flake; a genuine hang would still blow past this.
jest.setTimeout(30_000);

const memoryStore: Record<string, any> = {};
const mockStorageSet = jest.fn(async (items: Record<string, unknown>) => {
  Object.assign(memoryStore, items);
});
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: jest.fn(() => ({
    get: async (keys: string[]) => {
      const out: Record<string, any> = {};
      for (const k of keys) if (k in memoryStore) out[k] = memoryStore[k];
      return out;
    },
    set: (items: Record<string, unknown>) => mockStorageSet(items),
    remove: async (keys: string[]) => {
      for (const k of keys) delete memoryStore[k];
    }
  })),
  StorageProvider: class {}
}));

const mockCreateMidenWallet = jest.fn(async (_type: any, _seed: Uint8Array) => 'acc-pub-key-1');
const mockGetAccounts = jest.fn(async () => [] as any[]);
const mockGetAccount = jest.fn(async (_id: string) => null as any);
const mockSyncState = jest.fn(async () => {});
const mockAccountsInsert = jest.fn(async (_options: any) => {});
const mockKeystoreInsert = jest.fn(async (_id: any, _secretKey: any) => {});
// vault.ts re-checks lock-hold ownership before pre-write WASM calls (#788
// follow-up), so the lock mock has to hand its callback a hold and back
// assertWasmHoldCurrent with the real comparison — a no-op would leave the
// guards untestable, and no export at all would make them a TypeError.
let currentWasmHold: object | null = null;
const lockLabels: Array<string | undefined> = [];
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: jest.fn(async (_options?: any) => ({
    createMidenWallet: (...args: unknown[]) => mockCreateMidenWallet(...(args as [any, Uint8Array])),
    importPublicMidenWalletFromSeed: async (_seed: Uint8Array) => 'acc-pub-key-imported',
    importAccountBySeed: async (_walletType: any, _seed: Uint8Array) => 'acc-pub-key-imported',
    getAccounts: () => mockGetAccounts(),
    getAccount: (id: string) => mockGetAccount(id),
    syncState: () => mockSyncState(),
    network: 'devnet',
    client: {
      accounts: { insert: mockAccountsInsert },
      keystore: { insert: mockKeystoreInsert }
    }
  })),
  installRealmKeystore: jest.fn(),
  uninstallRealmKeystore: jest.fn(),
  isRealmKeystoreInstalled: () => true,
  getCurrentWasmLockHold: () => currentWasmHold,
  assertWasmHoldCurrent: (hold: object | null, where: string) => {
    if (hold !== null && hold === currentWasmHold) return;
    throw new Error(`operation abandoned ${where}`);
  },
  withWasmClientLock: async <T>(fn: (hold: object) => Promise<T>, options?: { label?: string }) => {
    lockLabels.push(options?.label);
    const hold = {};
    currentWasmHold = hold;
    try {
      return await fn(hold);
    } finally {
      if (currentWasmHold === hold) currentWasmHold = null;
    }
  },
  runWhenClientIdle: () => {}
}));

jest.mock('../sdk/helpers', () => ({
  getBech32AddressFromAccountId: jest.fn((id: any) => (typeof id === 'string' ? id : 'bech32:unknown')),
  sameWalletAccountId: (a: string, b: string) => (a.split('_')[0] ?? a) === (b.split('_')[0] ?? b)
}));

jest.mock('lib/miden/reset', () => {
  const actual = jest.requireActual<typeof import('lib/miden/reset')>('lib/miden/reset');
  return {
    PRESERVED_STORAGE_KEYS: actual.PRESERVED_STORAGE_KEYS,
    // Mirrors the real reset: every key but the kept list goes.
    clearStorage: jest.fn(async (_clearDb: boolean = true, keep: readonly string[] = actual.PRESERVED_STORAGE_KEYS) => {
      for (const k of Object.keys(memoryStore)) if (!keep.includes(k)) delete memoryStore[k];
    })
  };
});

jest.mock('lib/platform', () => ({
  isExtension: jest.fn(() => true),
  isDesktop: jest.fn(() => false),
  isMobile: jest.fn(() => false),
  isIOS: jest.fn(() => false),
  isAndroid: jest.fn(() => false)
}));

jest.mock('lib/i18n', () => ({
  getMessage: jest.fn((key: string, substitutions?: any) => {
    if (key === 'defaultAccountName') {
      return `Account ${substitutions?.accountNumber ?? ''}`;
    }
    return key;
  })
}));

const mockSign = jest.fn(() => ({
  serialize: jest.fn(() => new Uint8Array([0xff, 0xaa, 0xbb, 0xcc])),
  free: jest.fn()
}));
const mockPublicKey = jest.fn(() => ({ serialize: jest.fn(() => new Uint8Array([0xff, 0x11, 0x22, 0x33])) }));
const mockAuthSecretKeyDeserialize = jest.fn((_bytes?: Uint8Array) => ({
  sign: mockSign,
  signData: jest.fn(() => ({ serialize: jest.fn(() => new Uint8Array([1, 2, 3])), free: jest.fn() })),
  publicKey: mockPublicKey,
  free: jest.fn()
}));
const mockWordFromHex = jest.fn((_hex: string) => ({ __wordMarker: 'word' }));
const mockSigningInputsDeserialize = jest.fn((bytes: Uint8Array) => ({
  // The discriminant byte stands in for the variant (0 summary, 1 arbitrary, 2 blind, as `SigningInputsType`), and
  // the other bytes are the preimage elements the sign rule reads.
  variantType: bytes[0] ?? 0,
  toElements: () => {
    const elements = Array.from(bytes.slice(1), byte => ({ asInt: () => BigInt(byte), free: jest.fn() }));
    return { length: () => elements.length, get: (index: number) => elements[index], free: jest.fn() };
  },
  free: jest.fn()
}));
// The domain module returns the word both key paths sign. The discriminant byte stands in for the variant: a
// signingInputs request with a non-zero discriminant (Arbitrary 1, Blind 2) is the domain word DOMAIN_FILL, and
// discriminant 0 is a TransactionSummary, whose word is that byte. The hot key signs only Arbitrary inputs.
const DOMAIN_FILL = 0xd0;
const mockSignBytesInputs = jest.fn((bytes: Uint8Array, kind: string) => {
  const fill = kind === 'signingInputs' && (bytes[0] ?? 0) !== 0 ? DOMAIN_FILL : (bytes[0] ?? 0);
  return {
    toHex: () => `0x${fill.toString(16).padStart(2, '0').repeat(32)}`,
    serialize: () => new Uint8Array(32).fill(fill),
    free: jest.fn()
  };
});
jest.mock('lib/miden/sign-bytes/domain', () => ({
  signBytesInputs: (bytes: Uint8Array, kind: string) => mockSignBytesInputs(bytes, kind)
}));
const HOT_COMMITMENT = 'deadbeef'.repeat(8);
const mockCommitmentFromPublicKeyHex = jest.fn(async (publicKeyHex: string) =>
  publicKeyHex === 'hotpub-123' ? `0x${HOT_COMMITMENT}` : `0x${'ee'.repeat(32)}`
);
jest.mock('lib/secure-hot-key/commitment', () => ({
  ...jest.requireActual('lib/secure-hot-key/commitment'),
  commitmentFromPublicKeyHex: (publicKeyHex: string) => mockCommitmentFromPublicKeyHex(publicKeyHex)
}));
jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const base = jest.requireActual('../../../../__mocks__/wasmMock.js');
  return {
    ...base,
    AuthSecretKey: {
      deserialize: (bytes: Uint8Array) => mockAuthSecretKeyDeserialize(bytes),
      ecdsaWithRNG: jest.fn(() => ({ __marker: 'ecdsa-secret' }))
    },
    SigningInputs: { deserialize: (bytes: Uint8Array) => mockSigningInputsDeserialize(bytes) },
    SigningInputsType: { TransactionSummary: 0, Arbitrary: 1, Blind: 2 },
    Word: { deserialize: jest.fn(() => ({})), fromHex: (h: string) => mockWordFromHex(h) },
    AccountBuilder: jest.fn().mockImplementation(() => {
      const built = {
        account: {
          id: () => ({ __marker: 'imported-account-id' }),
          isFaucet: () => false,
          isNetwork: () => false
        }
      };
      const builder: any = {
        accountType: jest.fn(() => builder),
        storageMode: jest.fn(() => builder),
        withAuthComponent: jest.fn(() => builder),
        withBasicWalletComponent: jest.fn(() => builder),
        build: jest.fn(() => built)
      };
      return builder;
    }),
    AccountComponent: { createAuthComponentFromSecretKey: jest.fn(() => ({ __marker: 'auth-component' })) },
    AccountStorageMode: { public: jest.fn(() => 'public-mode'), private: jest.fn(() => 'private-mode') },
    AccountType: { RegularAccountImmutableCode: 2 }
  };
});

const mockSignWithHotKey = jest.fn(async () => ({ signatureHex: '0xnative' }));
jest.mock('lib/secure-hot-key/hotKeyPlugin', () => ({
  HotKey: { signWithHotKey: () => mockSignWithHotKey() }
}));

const mockRevealHotKey = jest.fn(async (_ciphertext: string, _approval?: string) => 'ab'.repeat(32));
jest.mock('lib/secure-hot-key', () => ({
  ...jest.requireActual<object>('lib/secure-hot-key'),
  revealHotKey: (ciphertext: string, approval?: string) => mockRevealHotKey(ciphertext, approval)
}));

const { isDesktop, isMobile } = jest.requireMock('lib/platform');

const VAULT_PREFIX = 'vault';
const ck = (id: string) => `${VAULT_PREFIX}_${id}`;
const keys = {
  check: ck('check'),
  mnemonic: ck('mnemonic'),
  accPubKey: (pk: string) => `${ck('accpubkey')}_${pk}`,
  accAuthSecretKey: (pk: string) => `${ck('accauthsecretkey')}_${pk}`,
  currentAccPubKey: ck('curraccpubkey'),
  accounts: ck('accounts'),
  ownMnemonic: ck('ownmnemonic'),
  vaultKeyPassword: 'vault_key_password',
  vaultKeyHardware: 'vault_key_hardware'
};

const VALID_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

async function seedVault(
  password: string,
  opts: {
    accounts?: Array<{ publicKey: string; name: string; isPublic: boolean; type: WalletType }>;
    currentPk?: string;
  } = {}
): Promise<Vault> {
  const vaultKeyBytes = Passworder.generateVaultKey();
  const vaultKey = await Passworder.importVaultKey(vaultKeyBytes);
  const encryptedVaultKey = await Passworder.encryptVaultKeyWithPassword(vaultKeyBytes, password);
  await savePlain(keys.vaultKeyPassword, encryptedVaultKey);

  const accounts = opts.accounts ?? [
    { publicKey: 'acc-pub-key-1', name: 'Miden Account 1', isPublic: true, type: WalletType.OnChain }
  ];
  const currentPk = opts.currentPk ?? (accounts.length > 0 ? accounts[0]!.publicKey : 'no-accounts');

  const writes: [string, any][] = [
    [keys.check, VALID_MNEMONIC],
    [keys.mnemonic, VALID_MNEMONIC],
    [keys.accounts, accounts]
  ];
  await encryptAndSaveMany(writes, vaultKey);
  await savePlain(keys.currentAccPubKey, currentPk);
  await savePlain(keys.ownMnemonic, false);

  return new (Vault as any)(vaultKey);
}

beforeEach(() => {
  for (const k of Object.keys(memoryStore)) delete memoryStore[k];
  jest.clearAllMocks();
  (isDesktop as jest.Mock).mockReturnValue(false);
  (isMobile as jest.Mock).mockReturnValue(false);
  mockAuthSecretKeyDeserialize.mockReturnValue({
    sign: mockSign,
    signData: jest.fn(() => ({ serialize: jest.fn(() => new Uint8Array([1, 2, 3])), free: jest.fn() })),
    publicKey: mockPublicKey,
    free: jest.fn()
  } as any);
});

describe('Vault instance signWord', () => {
  it('keeps reviewed Sepolia commitments on mobile software keys only', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    const { isAndroid } = jest.requireMock('lib/platform');
    isAndroid.mockReturnValueOnce(true);
    const vault = await seedVault('pw');
    await encryptAndSaveMany(
      [
        [keys.accAuthSecretKey('legacy'), 'tag:payload'],
        [keys.accAuthSecretKey('falcon'), 'falcon:v2:tag:handle'],
        [keys.accAuthSecretKey('software'), '01020304']
      ],
      (vault as any).vaultKey
    );
    const check = jest.fn<void, []>(() => {
      throw new Error('Circle withdrawal requires a new review');
    });
    for (const key of ['legacy', 'falcon']) {
      await expect(vault.signWord(key, '0xabc', undefined, undefined, check)).rejects.toThrow(
        'This device key cannot enforce the Circle withdrawal review deadline'
      );
    }
    expect(check).not.toHaveBeenCalled();
    expect(mockSignWithHotKey).not.toHaveBeenCalled();
    expect(mockSign).not.toHaveBeenCalled();
    check.mockImplementation(() => undefined);
    await expect(vault.signWord('software', '0xabc', undefined, undefined, check)).resolves.toBe('0xaabbcc');
    expect(check).toHaveBeenCalledTimes(1);
    expect(mockSign).toHaveBeenCalledTimes(1);
    await expect(vault.signWord('legacy', '0xabc')).resolves.toBe('0xnative');
    expect(mockSignWithHotKey).toHaveBeenCalledTimes(1);
  });

  it('returns a 0x-prefixed hex signature derived from the stored secret', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('acc-pub-key-1'), '01020304']], vaultKey);

    // Default mock sign() serialize returns [0xff, 0xaa, 0xbb, 0xcc].
    // signWord slices off the leading byte → 'aabbcc'.
    const sig = await vault.signWord('acc-pub-key-1', '0xdeadbeef');
    expect(sig).toBe('0xaabbcc');
    expect(mockWordFromHex).toHaveBeenCalledWith('0xdeadbeef');
    expect(mockSign).toHaveBeenCalled();
  });
});

describe('Vault instance signData - Guardian account', () => {
  const GUARDIAN_ADDR = 'mtst1-guardian-addr';

  async function seedGuardianVault(): Promise<Vault> {
    const vault = await seedVault('pw', {
      accounts: [
        {
          publicKey: GUARDIAN_ADDR,
          name: 'Guardian 1',
          isPublic: false,
          type: WalletType.Guardian,
          // 3-key model: the signing key lives under the secure-hot-key facade,
          // keyed by hotPublicKey — NOT under the commitment the dApp resolves.
          hotPublicKey: 'hotpub-123',
          coldPublicKey: 'coldpub-456'
        } as any
      ],
      currentPk: GUARDIAN_ADDR
    });
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    // Hot ciphertext stored under hotPublicKey, matching persistGuardianKeys.
    await encryptAndSaveMany([[keys.accAuthSecretKey('hotpub-123'), '0a0b0c']], vaultKey);
    // A decoy under the connect commitment: the default path would sign with it. For a real Guardian account this
    // slot (under the cold commitment) holds the recovery key, so a Guardian request must never read it.
    await encryptAndSaveMany([[keys.accAuthSecretKey(HOT_COMMITMENT), 'dec0de']], vaultKey);
    return vault;
  }

  it('signs arbitrary signing inputs via the hot key when routed by accountId', async () => {
    const vault = await seedGuardianVault();
    lockLabels.length = 0;

    // Arbitrary signing inputs (discriminant 0x01) with a three-element preimage, base64-encoded.
    const data = u8ToB64(new Uint8Array([0x01, 0x0a, 0x0b, 0x0c]));
    // The commitment the dApp received at connect: the hot key's, with a decoy stored under it.
    const commitment = HOT_COMMITMENT;

    const sig = await vault.signData(commitment, data, 'signingInputs', GUARDIAN_ADDR);

    expect(lockLabels).toEqual(['dapp-sign-rule', 'sign-data-hot-resolve', 'sign-data-hot-word']);
    // signBytes must return the FULL serialized Signature (scheme tag + raw sig), matching the
    // default path and what @openzeppelin's MidenWalletSigner expects — it strips the leading tag
    // byte itself before handing the raw ECDSA signature to Guardian. `signWord`/`signHotDigest`
    // strip that tag (mock sign() → [0xff,0xaa,0xbb,0xcc], slice(1) → [0xaa,0xbb,0xcc]); signData
    // re-prepends the ECDSA scheme tag (0x01) so the returned bytes deserialize as a full Signature.
    const returned = b64ToU8(sig.signature);
    expect(returned[0]).toBe(0x01); // ECDSA Signature scheme tag
    expect(Array.from(returned.slice(1))).toEqual([0xaa, 0xbb, 0xcc]); // raw sig after MidenWalletSigner strips the tag
    // Signed the domain commitment of the signing inputs, via the hot (secure-hot-key) path.
    expect(mockWordFromHex).toHaveBeenCalledWith(`0x${DOMAIN_FILL.toString(16).repeat(32)}`);
  });

  it('refuses a word request with the sign rule and signs nothing', async () => {
    const vault = await seedGuardianVault();
    mockAuthSecretKeyDeserialize.mockClear();

    const data = u8ToB64(new Uint8Array(32).fill(0xab));

    const refusal = vault.signData(HOT_COMMITMENT, data, 'word', GUARDIAN_ADDR);
    await expect(refusal).rejects.toThrow(PublicError);
    await expect(refusal).rejects.toThrow(DAPP_SIGN_RULE);
    expect(mockWordFromHex).not.toHaveBeenCalled();
    expect(mockAuthSecretKeyDeserialize).not.toHaveBeenCalled();
  });

  it('throws a clear error for a Guardian account whose device (hot) key is not active yet', async () => {
    const addr = 'mtst1-guardian-pending';
    const vault = await seedVault('pw', {
      accounts: [
        {
          publicKey: addr,
          name: 'Guardian pending',
          isPublic: false,
          type: WalletType.Guardian,
          // Recovered Guardian account pending device-key activation: cold key
          // only, no hot key to sign arbitrary digests with yet.
          coldPublicKey: 'coldpub-only',
          requiresHotKeyRotation: true
        } as any
      ],
      currentPk: addr
    });
    const data = u8ToB64(new Uint8Array([0x01, 0x22]));

    await expect(vault.signData('some-commitment', data, 'signingInputs', addr)).rejects.toThrow(/everyday key/i);
  });

  it('refuses a word request for a Guardian account with no everyday key with the sign rule', async () => {
    const addr = 'mtst1-guardian-pending-word';
    const vault = await seedVault('pw', {
      accounts: [
        {
          publicKey: addr,
          name: 'Guardian pending',
          isPublic: false,
          type: WalletType.Guardian,
          coldPublicKey: 'coldpub-only',
          requiresHotKeyRotation: true
        } as any
      ],
      currentPk: addr
    });

    const refusal = vault.signData('some-commitment', u8ToB64(new Uint8Array(32).fill(0x22)), 'word', addr);
    await expect(refusal).rejects.toThrow(DAPP_SIGN_RULE);
  });

  it('still uses the default key path for a non-Guardian account when accountId is passed', async () => {
    const addr = 'mtst1-plain';
    const commitment = 'cafe'.repeat(16); // 32 bytes
    const vault = await seedVault('pw', {
      accounts: [{ publicKey: addr, name: 'Plain', isPublic: true, type: WalletType.OnChain } as any],
      currentPk: addr
    });
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey(commitment), '01020304']], vaultKey);

    const data = u8ToB64(new Uint8Array([0x01, 0x11, 0x11]));
    const sig = await vault.signData(commitment, data, 'signingInputs', addr);
    const word = mockSignBytesInputs.mock.results.at(-1)!.value;
    const key = mockAuthSecretKeyDeserialize.mock.results.at(-1)!.value;

    // Default path signs that word with the key's sign and returns the full serialized signature.
    expect(mockSign).toHaveBeenCalledWith(word);
    expect(key.signData).not.toHaveBeenCalled();
    expect(Array.from(b64ToU8(sig.signature))).toEqual([0xff, 0xaa, 0xbb, 0xcc]);
    expect(mockWordFromHex).not.toHaveBeenCalled();
  });

  it.each([
    ['a raw word', 'word' as const, new Uint8Array(32).fill(0x11)],
    ['transaction summary signing inputs', 'signingInputs' as const, new Uint8Array([0x00, 0x10, 0x20])],
    ['blind signing inputs', 'signingInputs' as const, new Uint8Array([0x02, 0x10, 0x20])],
    [
      'an arbitrary preimage of 257 elements',
      'signingInputs' as const,
      new Uint8Array([0x01, ...Array(257).fill(0x07)])
    ]
  ])('signs %s for a single-key account as before: the sign rule is Guardian-only', async (_case, kind, payload) => {
    const addr = 'mtst1-plain-unrestricted';
    const commitment = 'cafe'.repeat(16);
    const vault = await seedVault('pw', {
      accounts: [{ publicKey: addr, name: 'Plain', isPublic: true, type: WalletType.OnChain } as any],
      currentPk: addr
    });
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey(commitment), '01020304']], vaultKey);
    mockAuthSecretKeyDeserialize.mockClear();
    mockSignBytesInputs.mockClear();
    mockSigningInputsDeserialize.mockClear();
    const getWasm = jest.requireMock('@miden-sdk/miden-sdk/lazy').getWasmOrThrow as jest.Mock;
    getWasm.mockClear();

    const sig = await vault.signData(commitment, u8ToB64(payload), kind, addr);

    // The domain module and the stored key sign, and the rule's SDK decode never runs.
    expect(mockSignBytesInputs).toHaveBeenCalledWith(payload, kind);
    expect(mockAuthSecretKeyDeserialize).toHaveBeenCalledTimes(1);
    expect(sig.signature).toBe(u8ToB64(new Uint8Array([0xff, 0xaa, 0xbb, 0xcc])));
    expect(mockSigningInputsDeserialize).not.toHaveBeenCalled();
    expect(getWasm).not.toHaveBeenCalled();
  });

  it('applies the sign rule by account kind: a word is refused for a Guardian, signed for a single-key account', async () => {
    const word = u8ToB64(new Uint8Array(32).fill(0x11));
    const guardian = await seedGuardianVault();
    await expect(guardian.signData(HOT_COMMITMENT, word, 'word', GUARDIAN_ADDR)).rejects.toThrow(DAPP_SIGN_RULE);

    const addr = 'mtst1-plain-by-kind';
    const commitment = 'cafe'.repeat(16);
    const plain = await seedVault('pw', {
      accounts: [{ publicKey: addr, name: 'Plain', isPublic: true, type: WalletType.OnChain } as any],
      currentPk: addr
    });
    await encryptAndSaveMany([[keys.accAuthSecretKey(commitment), '01020304']], (plain as any).vaultKey as CryptoKey);
    await expect(plain.signData(commitment, word, 'word', addr)).resolves.toMatchObject({
      signature: u8ToB64(new Uint8Array([0xff, 0xaa, 0xbb, 0xcc]))
    });
  });

  it('the hot key signs the word the single-key path signs for arbitrary signing inputs', async () => {
    const payload = new Uint8Array([0x01, 0x10, 0x20]);
    const guardian = await seedGuardianVault();
    const hot = await guardian.signData(HOT_COMMITMENT, u8ToB64(payload), 'signingInputs', GUARDIAN_ADDR);
    expect(mockSignBytesInputs).toHaveBeenLastCalledWith(payload, 'signingInputs');

    const addr = 'mtst1-plain-parity';
    const commitment = 'cafe'.repeat(16);
    const plain = await seedVault('pw', {
      accounts: [{ publicKey: addr, name: 'Plain', isPublic: true, type: WalletType.OnChain } as any],
      currentPk: addr
    });
    const vaultKey = (plain as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey(commitment), '01020304']], vaultKey);
    const single = await plain.signData(commitment, u8ToB64(payload), 'signingInputs', addr);
    expect(mockSignBytesInputs).toHaveBeenLastCalledWith(payload, 'signingInputs');

    expect(hot.signedCommitment).toBe(single.signedCommitment);
    expect(mockWordFromHex).toHaveBeenCalledWith(`0x${Buffer.from(b64ToU8(single.signedCommitment)).toString('hex')}`);
  });

  it('signs arbitrary signing inputs with the hot key over their domain commitment', async () => {
    const vault = await seedGuardianVault();
    const payload = new Uint8Array([0x01, 0x10, 0x20]);
    mockAuthSecretKeyDeserialize.mockClear();

    const sig = await vault.signData(HOT_COMMITMENT, u8ToB64(payload), 'signingInputs', GUARDIAN_ADDR);

    expect(Array.from(b64ToU8(sig.signature))).toEqual([0x01, 0xaa, 0xbb, 0xcc]);
    expect(mockSignBytesInputs).toHaveBeenLastCalledWith(payload, 'signingInputs');
    // Arbitrary: the domain commitment.
    expect(mockWordFromHex).toHaveBeenCalledWith(`0x${DOMAIN_FILL.toString(16).padStart(2, '0').repeat(32)}`);
    // Only the hot ciphertext (0a0b0c) is ever deserialized, never the decoy (dec0de) under the commitment.
    const deserialized = mockAuthSecretKeyDeserialize.mock.calls.map(([bytes]) => Buffer.from(bytes!).toString('hex'));
    expect(deserialized).toEqual(['0a0b0c']);
  });

  it.each([
    ['transaction summary signing inputs', new Uint8Array([0x00, 0x10, 0x20])],
    ['blind signing inputs', new Uint8Array([0x02, 0x10, 0x20])],
    // Arbitrary, 24 elements, the first is 1: the layout of `TransactionSummary::to_elements`.
    [
      'an arbitrary preimage with the transaction summary layout',
      new Uint8Array([0x01, 0x01, ...Array(23).fill(0x07)])
    ],
    // Arbitrary, 24 elements, the first is 2: the length of a transaction summary of a later version.
    ['an arbitrary 24-element preimage of another version', new Uint8Array([0x01, 0x02, ...Array(23).fill(0x07)])]
  ])('refuses %s with the sign rule and signs nothing', async (_case, payload) => {
    const vault = await seedGuardianVault();
    mockAuthSecretKeyDeserialize.mockClear();

    const refusal = vault.signData(HOT_COMMITMENT, u8ToB64(payload), 'signingInputs', GUARDIAN_ADDR);
    await expect(refusal).rejects.toThrow(PublicError);
    await expect(refusal).rejects.toThrow(DAPP_SIGN_RULE);
    expect(mockWordFromHex).not.toHaveBeenCalled();
    expect(mockAuthSecretKeyDeserialize).not.toHaveBeenCalled();
  });

  it.each(['signingInputs'] as const)(
    'refuses a %s request from a session whose key is no longer the hot key',
    async kind => {
      const vault = await seedGuardianVault();
      const data = u8ToB64(new Uint8Array(32).fill(0x01));

      await expect(vault.signData('ab'.repeat(32), data, kind, GUARDIAN_ADDR)).rejects.toThrow(/reconnect/i);
      expect(mockWordFromHex).not.toHaveBeenCalled();
    }
  );

  // The sign gate accepts the connect response's base64 verbatim and any-case 0x/0X hex, so the hot-key check
  // has to read every one of them or it refuses a request the gate let through.
  describe.each([
    ['base64 of its 32 bytes', (hex: string) => u8ToB64(new Uint8Array(Buffer.from(hex, 'hex')))],
    ['uppercase 0X hex', (hex: string) => `0X${hex.toUpperCase()}`]
  ])('with the commitment as %s', (_encoding, encode) => {
    it('signs a signingInputs request with the hot key', async () => {
      const vault = await seedGuardianVault();
      const data = u8ToB64(new Uint8Array(32).fill(0x01));

      await expect(vault.signData(encode(HOT_COMMITMENT), data, 'signingInputs', GUARDIAN_ADDR)).resolves.toMatchObject(
        {
          signature: u8ToB64(new Uint8Array([0x01, 0xaa, 0xbb, 0xcc]))
        }
      );
    });

    it.each(['signingInputs'] as const)('refuses a %s request for a different commitment', async kind => {
      const vault = await seedGuardianVault();
      const data = u8ToB64(new Uint8Array(32).fill(0x01));

      await expect(vault.signData(encode('ab'.repeat(32)), data, kind, GUARDIAN_ADDR)).rejects.toThrow(/reconnect/i);
      expect(mockWordFromHex).not.toHaveBeenCalled();
    });
  });

  it.each(['signingInputs'] as const)('refuses a %s request whose key is not a commitment', async kind => {
    const vault = await seedGuardianVault();
    const data = u8ToB64(new Uint8Array(32).fill(0x01));

    await expect(vault.signData('not a commitment', data, kind, GUARDIAN_ADDR)).rejects.toThrow(/reconnect/i);
    expect(mockWordFromHex).not.toHaveBeenCalled();
  });

  it.each([
    ['a recovered account awaiting its everyday key', { coldPublicKey: 'coldpub-only', requiresHotKeyRotation: true }],
    ['an account with no key at all', {}]
  ])('refuses signing inputs for %s with the everyday-key message', async (_case, fields) => {
    const addr = 'mtst1-guardian-keyless';
    const vault = await seedVault('pw', {
      accounts: [
        { publicKey: addr, name: 'Guardian keyless', isPublic: false, type: WalletType.Guardian, ...fields } as any
      ],
      currentPk: addr
    });
    const data = u8ToB64(new Uint8Array([0x01, 0x10]));

    await expect(vault.signData(HOT_COMMITMENT, data, 'signingInputs', addr)).rejects.toThrow(/everyday key/i);
  });
});

describe('Vault instance getPublicKeyForCommitment', () => {
  it('returns the hex public key (with the type-prefix byte stripped)', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('pkc-1'), 'aabbccdd']], vaultKey);

    // publicKey().serialize() is mocked to [0xff, 0x11, 0x22, 0x33] → '112233'.
    const pk = await vault.getPublicKeyForCommitment('pkc-1');
    expect(pk).toBe('112233');
  });

  it('wraps missing-secret errors in a PublicError', async () => {
    const vault = await seedVault('pw');
    // No secret key stored under 'pkc-missing' → fetchAndDecryptOne throws.
    await expect(vault.getPublicKeyForCommitment('pkc-missing')).rejects.toThrow(PublicError);
  });
});

describe('Vault.createHDAccount: concatAccount duplicate guard', () => {
  it('throws PublicError when the new account collides with an existing publicKey', async () => {
    const vault = await seedVault('pw');
    // Force createMidenWallet to return the same publicKey that's already in
    // the seeded accounts list. concatAccount must reject the duplicate.
    mockCreateMidenWallet.mockResolvedValueOnce('acc-pub-key-1');
    await expect(vault.createHDAccount(WalletType.OnChain)).rejects.toThrow(PublicError);
  });
});

describe('Vault.importAccountFromPrivateKey: pickFreshAccountName collision walk', () => {
  const VALID_HEX = 'deadbeefcafebabe1234567890abcdefdeadbeefcafebabe1234567890abcdef';

  it('skips past Account 1 / Account 2 to land on the next free template slot', async () => {
    const vault = await seedVault('pw', {
      accounts: [
        { publicKey: 'acc-a', name: 'Account 1', isPublic: true, type: WalletType.OnChain },
        { publicKey: 'acc-b', name: 'Account 2', isPublic: true, type: WalletType.OnChain }
      ],
      currentPk: 'acc-a'
    });
    const accounts = await vault.importAccountFromPrivateKey(VALID_HEX);
    expect(accounts[2]!.name).toBe('Account 3');
  });
});

describe('Vault.fetchAccounts: not-array throw', () => {
  it('throws PublicError when the persisted accounts slot is not an array', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    // Overwrite the accounts slot with a non-array value: fetchAndDecryptOne
    // will return the bogus shape and the Array.isArray guard must reject it.
    await encryptAndSaveMany([[keys.accounts, { not: 'an-array' }]], vaultKey);
    await expect(vault.fetchAccounts()).rejects.toThrow(PublicError);
  });
});

describe('Vault.spawnFromMidenClient: error branches', () => {
  it('throws when called with no password and no hardware available', async () => {
    // Extension platform → isHardwareSecurityAvailableForVault returns false →
    // spawnFromMidenClient hits `if (!password) throw 'Password is required...'`.
    // The accounts list must be NON-empty: the empty-list guard now runs first, so
    // passing [] would land on that throw instead and leave this branch untested.
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    await expect(
      Vault.spawnFromMidenClient(
        '',
        VALID_MNEMONIC,
        [{ publicKey: 'pk-1', name: 'A', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }],
        []
      )
    ).rejects.toThrow('Password is required for password-based vault protection');
  });

  it('throws when walletAccounts is empty, before anything is written', async () => {
    await expect(Vault.spawnFromMidenClient('pw', VALID_MNEMONIC, [], [])).rejects.toThrow(
      'Encrypted file contains no restorable accounts'
    );
  });
});

describe('Vault.revealPrivateKey: not-found path', () => {
  it('throws PublicError when the stored secret is empty/falsy after decrypt', async () => {
    const vault = await seedVault('pw');
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    // Persist an empty string under the expected slot. fetchAndDecryptOne
    // returns the falsy value, so the `if (!secretKeyHex)` guard fires.
    await encryptAndSaveMany([[keys.accAuthSecretKey('acc-empty'), '']], vaultKey);
    await expect(Vault.revealPrivateKey('acc-empty', 'pw')).rejects.toThrow(PublicError);
  });
});

// Hardware-success paths require mocking the dynamic-imported `lib/biometric`
// module. The existing vault.test.ts uses jest.doMock with virtual:true; mirror
// that pattern in an isolated describe so the module registration doesn't bleed
// into the other tests above.
describe('Vault hardware-backed unlock + reveal', () => {
  let storedHardwareB64: string | null = null;

  beforeAll(() => {
    jest.doMock(
      'lib/biometric',
      () => ({
        isHardwareSecurityAvailable: jest.fn(async () => true),
        hasHardwareKey: jest.fn(async () => false),
        generateHardwareKey: jest.fn(async () => {}),
        encryptWithHardwareKey: jest.fn(async (b: string) => {
          storedHardwareB64 = b;
          return `enc(${b})`;
        }),
        discardRevealApproval: jest.fn(async () => {}),
        decryptWithHardwareKey: jest.fn(async (encrypted: string) => {
          // The vault stores the encrypted blob; decryption must round-trip
          // back to the original base64 vault-key bytes.
          if (encrypted.startsWith('enc(') && encrypted.endsWith(')')) {
            return encrypted.slice(4, -1);
          }
          return storedHardwareB64 ?? '';
        })
      }),
      { virtual: true }
    );
  });

  afterAll(() => {
    jest.dontMock('lib/biometric');
  });

  beforeEach(() => {
    storedHardwareB64 = null;
  });

  it('tryHardwareUnlock returns a Vault instance when the hardware decrypt succeeds', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    (isDesktop as jest.Mock).mockReturnValue(false);
    // Spawn-without-password takes the hardware-only branch and stores the
    // encrypted vault key under VAULT_KEY_HARDWARE_STORAGE_KEY.
    await Vault.spawn(WalletType.OnChain, undefined as any, VALID_MNEMONIC);
    const unlocked = await Vault.tryHardwareUnlock();
    expect(unlocked).toBeInstanceOf(Vault);
  });

  it('revealPrivateKey without a password takes the hardware-vault-key branch', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    (isDesktop as jest.Mock).mockReturnValue(false);
    const vault = await Vault.spawn(WalletType.OnChain, undefined as any, VALID_MNEMONIC);
    const vaultKey = (vault as any).vaultKey as CryptoKey;
    await encryptAndSaveMany([[keys.accAuthSecretKey('pkc-hw'), '4242']], vaultKey);

    const sk = await Vault.revealPrivateKey('pkc-hw');
    expect(sk).toBe('4242');
  });

  it('Vault.setup() without a password returns the unlocked Vault when hardware unlock succeeds', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    (isDesktop as jest.Mock).mockReturnValue(false);
    // Spawn hardware-only first so the encrypted vault key is stored.
    await Vault.spawn(WalletType.OnChain, undefined as any, VALID_MNEMONIC);
    // Now setup() with no password drops into the `if (vault) return vault` arm.
    const unlocked = await Vault.setup();
    expect(unlocked).toBeInstanceOf(Vault);
  });

  describe('one prompt per action', () => {
    it.each<[string, () => Promise<unknown>, string]>([
      ['unlock', () => Vault.setup(), 'authReasonUnlock'],
      ['view the recovery phrase', () => Vault.revealMnemonic(), 'authReasonViewRecoveryPhrase'],
      ['reveal the private key', () => Vault.revealPrivateKey('aabb'), 'authReasonRevealPrivateKey'],
      ['reveal the everyday key', () => Vault.revealHotKey('acc-pub-key-1'), 'authReasonRevealEverydayKey'],
      [
        'export an account file',
        () => Vault.withAccountFileKeyReader('acc-pub-key-1', undefined, async () => 1),
        'authReasonExportAccountFile'
      ],
      ['export the wallet file', () => Vault.exportWalletBackupMaterial(), 'authReasonExportWalletFile'],
      [
        'change a spending limit',
        () => Vault.verifyProtector(undefined, 'change-spending-limit'),
        'authReasonChangeSpendingLimit'
      ],
      [
        'approve an over-limit transaction',
        () => Vault.verifyProtector(undefined, 'over-limit-transaction'),
        'authReasonOverLimitTransaction'
      ],
      ['remove a device', () => Vault.verifyProtector(undefined, 'remove-device'), 'authReasonRemoveDevice'],
      ['switch Guardian', () => Vault.verifyProtector(undefined, 'switch-guardian'), 'authReasonSwitchGuardian']
    ])('asks once, naming the action, to %s', async (_action, run, reason) => {
      (isMobile as jest.Mock).mockReturnValue(true);
      (isDesktop as jest.Mock).mockReturnValue(false);
      await Vault.spawn(WalletType.OnChain, undefined as any, VALID_MNEMONIC);
      const decrypt = require('lib/biometric').decryptWithHardwareKey;
      decrypt.mockClear();

      // What each action does after the prompt is covered elsewhere; here only the prompt matters.
      await run().catch(() => {});

      expect(decrypt).toHaveBeenCalledTimes(1);
      expect(decrypt.mock.calls[0][2].reason).toBe(reason);
    });

    it('hands the approval of an everyday key reveal to the hot key, and drops it however the reveal ends', async () => {
      (isMobile as jest.Mock).mockReturnValue(true);
      (isDesktop as jest.Mock).mockReturnValue(false);
      const vault = await Vault.spawn(WalletType.OnChain, undefined as any, VALID_MNEMONIC);
      const vaultKey = (vault as any).vaultKey as CryptoKey;
      await encryptAndSaveMany(
        [
          [
            keys.accounts,
            [{ publicKey: 'g1', type: WalletType.Guardian, hotPublicKey: 'hot-pub-hex', evmAddress: '0xEvm' }]
          ],
          [keys.accAuthSecretKey('hot-pub-hex'), 'tag:payload'],
          [`${ck('accevmsecretkey')}_0xevm`, `0x${'cd'.repeat(32)}`]
        ],
        vaultKey
      );
      const biometric = require('lib/biometric');
      const decrypt = biometric.decryptWithHardwareKey;
      const unwrap = decrypt.getMockImplementation();
      const discard = biometric.discardRevealApproval;
      const approve = (id: string) => async (encrypted: string, onRewrapped: unknown, prompt: any) => {
        expect(prompt.revealHotKey.publicKey).toBe('hot-pub-hex');
        prompt.revealHotKey.onApproval(id);
        return unwrap(encrypted, onRewrapped);
      };

      decrypt.mockImplementationOnce(approve('APPROVAL'));
      await expect(Vault.revealHotKey('g1', undefined, 'hot-pub-hex')).resolves.toBe(
        `${'ab'.repeat(32)}:${'cd'.repeat(32)}`
      );
      expect(mockRevealHotKey).toHaveBeenLastCalledWith('tag:payload', 'APPROVAL');
      expect(discard).toHaveBeenLastCalledWith('APPROVAL');

      // A cancelled prompt reveals nothing.
      mockRevealHotKey.mockClear();
      decrypt.mockRejectedValueOnce(new Error('Authentication cancelled'));
      await expect(Vault.revealHotKey('g1', undefined, 'hot-pub-hex')).rejects.toThrow('cancelled');
      expect(mockRevealHotKey).not.toHaveBeenCalled();

      // A failure between the two native calls still drops the approval.
      decrypt.mockImplementationOnce(approve('UNUSED'));
      await expect(Vault.revealHotKey('no-such-account', undefined, 'hot-pub-hex')).rejects.toThrow(
        'Account not found'
      );
      expect(mockRevealHotKey).not.toHaveBeenCalled();
      expect(discard).toHaveBeenLastCalledWith('UNUSED');
    });

    it('names the setup when it wraps a new vault key', async () => {
      (isMobile as jest.Mock).mockReturnValue(true);
      (isDesktop as jest.Mock).mockReturnValue(false);
      const encrypt = require('lib/biometric').encryptWithHardwareKey;
      encrypt.mockClear();

      await Vault.spawn(WalletType.OnChain, undefined as any, VALID_MNEMONIC);

      expect(encrypt.mock.calls).toEqual([[expect.any(String), 'authReasonSetUp']]);
    });
    it('stores no wallet when the setup prompt is cancelled', async () => {
      (isMobile as jest.Mock).mockReturnValue(true);
      (isDesktop as jest.Mock).mockReturnValue(false);
      const encrypt = require('lib/biometric').encryptWithHardwareKey;
      encrypt.mockClear();
      encrypt.mockRejectedValueOnce(new Error('User canceled'));
      const before = JSON.stringify(memoryStore);

      await expect(Vault.spawn(WalletType.OnChain, undefined as any, VALID_MNEMONIC)).rejects.toThrow(PublicError);

      expect(encrypt).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(memoryStore)).toBe(before);
    });
  });

  describe('replacing the hardware wrapper', () => {
    // The platform decrypts the old wrapper and hands back a replacement, as iOS does for its earlier key.
    const decryptAndReplace =
      (beforeReplace: () => Promise<void> = async () => {}) =>
      async (encrypted: string, onRewrapped?: (rewrapped: string) => Promise<void>) => {
        await beforeReplace();
        await onRewrapped?.(`new-${encrypted}`);
        return encrypted.replace(/^(new-)*enc\(/, '').slice(0, -1);
      };

    const spawnHardwareWallet = async () => {
      (isMobile as jest.Mock).mockReturnValue(true);
      (isDesktop as jest.Mock).mockReturnValue(false);
      await Vault.spawn(WalletType.OnChain, undefined as any, VALID_MNEMONIC);
      return (await getPlain<string>(keys.vaultKeyHardware))!;
    };

    it('stores the replacement after unlocking with the old wrapper', async () => {
      const previous = await spawnHardwareWallet();
      require('lib/biometric').decryptWithHardwareKey.mockImplementationOnce(decryptAndReplace());

      expect(await Vault.tryHardwareUnlock()).toBeInstanceOf(Vault);
      expect(await getPlain(keys.vaultKeyHardware)).toBe(`new-${previous}`);
    });

    it('keeps a protector that changed while the prompt was open', async () => {
      await spawnHardwareWallet();
      require('lib/biometric').decryptWithHardwareKey.mockImplementationOnce(
        decryptAndReplace(() => savePlain(keys.vaultKeyHardware, 'another-wallet'))
      );

      await Vault.tryHardwareUnlock();
      expect(await getPlain(keys.vaultKeyHardware)).toBe('another-wallet');
    });

    it('does not restore a protector that was removed while the prompt was open', async () => {
      await spawnHardwareWallet();
      require('lib/biometric').decryptWithHardwareKey.mockImplementationOnce(
        decryptAndReplace(async () => {
          delete memoryStore[keys.vaultKeyHardware];
        })
      );

      await Vault.tryHardwareUnlock();
      expect(await getPlain(keys.vaultKeyHardware)).toBeUndefined();
    });

    it('still unlocks and keeps the old wrapper when the replacement cannot be written', async () => {
      const previous = await spawnHardwareWallet();
      require('lib/biometric').decryptWithHardwareKey.mockImplementationOnce(
        decryptAndReplace(async () => {
          mockStorageSet.mockRejectedValueOnce(new Error('disk full'));
        })
      );
      mockStorageSet.mockClear();

      expect(await Vault.tryHardwareUnlock()).toBeInstanceOf(Vault);
      expect(mockStorageSet).toHaveBeenCalled();
      expect(await getPlain(keys.vaultKeyHardware)).toBe(previous);
    });
  });

  it('verifyProtector uses hardware without replacing the installed vault', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    (isDesktop as jest.Mock).mockReturnValue(false);
    await Vault.spawn(WalletType.OnChain, undefined as any, VALID_MNEMONIC);
    const biometric = require('lib/biometric');
    const { installRealmKeystore } = jest.requireMock('../sdk/miden-client');
    biometric.decryptWithHardwareKey.mockClear();
    installRealmKeystore.mockClear();

    await expect(Vault.verifyProtector(undefined, 'remove-device')).resolves.toBeUndefined();

    expect(biometric.decryptWithHardwareKey).toHaveBeenCalledTimes(1);
    expect(installRealmKeystore).not.toHaveBeenCalled();
  });

  it('spawnFromMidenClient throws when hardware is available but prepareHardwareProtector reports failure', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    (isDesktop as jest.Mock).mockReturnValue(false);
    // Force the encryption step to throw on this call only so prepareHardwareProtector
    // returns null → prepareVaultProtector hits its `Hardware security setup failed` branch.
    const biometric = require('lib/biometric');
    biometric.encryptWithHardwareKey.mockRejectedValueOnce(new Error('hw-encrypt-fail'));
    await expect(
      Vault.spawnFromMidenClient(
        '',
        VALID_MNEMONIC,
        [{ publicKey: 'pk-1', name: 'A', isPublic: true, type: WalletType.OnChain, hdIndex: 0, authScheme: 'ecdsa' }],
        []
      )
    ).rejects.toThrow(PublicError);
  });
});
