/* eslint-disable import/first */
/**
 * Unit tests for `Vault.signGuardianAuth`, `Vault.signMultisigProposal`, and cosign hardening
 * in `src/lib/miden/back/vault.ts`.
 */

import { AuthSecretKey, PublicKey, Word } from '@miden-sdk/miden-sdk/lazy';
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { hexToBytes } from '@noble/hashes/utils';

import { DAPP_SIGN_RULE } from 'lib/miden/dapp-sign-rule';
import { MAX_TX_SUMMARY_B64_CHARS } from 'lib/miden/guardian-auth/digest';
import * as Passworder from 'lib/miden/passworder';
import { b64ToU8, bytesToHex, u8ToB64 } from 'lib/shared/helpers';
import { WalletAccount } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import { encryptAndSaveMany } from './safe-storage';
import { Vault } from './vault';

jest.setTimeout(60_000);

const memoryStore: Record<string, unknown> = {};
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: jest.fn(() => ({
    get: async (keys: string[]) => {
      const out: Record<string, unknown> = {};
      for (const k of keys) if (k in memoryStore) out[k] = memoryStore[k];
      return out;
    },
    set: async (items: Record<string, unknown>) => {
      Object.assign(memoryStore, items);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) delete memoryStore[k];
    }
  })),
  StorageProvider: class {}
}));

const mockLiveHandles = new Set<object>();
const mockSummaryDeserialize = jest.fn();
let mockOverrideSerializedSigTag: number | undefined;
let mockOverrideDerivedPublicKeyHex: string | undefined;

jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const base = jest.requireActual('../../../../__mocks__/wasmMock.js');
  const { secp256k1: curve } = jest.requireActual<typeof import('@noble/curves/secp256k1')>('@noble/curves/secp256k1');
  const { sha256: hash } = jest.requireActual<typeof import('@noble/hashes/sha2')>('@noble/hashes/sha2');
  const { keccak_256: keccak } = jest.requireActual<typeof import('@noble/hashes/sha3')>('@noble/hashes/sha3');
  const ECDSA = 0x01;
  const FALCON = 0x02;
  const FELT_MODULUS = 0xffffffff00000001n;

  const track = <T extends object>(value: T): T & { free: () => void } => {
    const tracked = Object.assign(value, {
      free: () => {
        mockLiveHandles.delete(tracked);
      }
    });
    mockLiveHandles.add(tracked);
    return tracked;
  };

  const makeFelt = (value: bigint) => {
    if (value < 0n || value >= FELT_MODULUS) throw new Error('non-canonical felt');
    return track({ asInt: () => value });
  };

  const makeWord = (bytes: Uint8Array) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const felts = [0, 8, 16, 24].map(offset => view.getBigUint64(offset, true) % FELT_MODULUS);
    const canonicalBytes = new Uint8Array(32);
    const canonicalView = new DataView(canonicalBytes.buffer);
    felts.forEach((f, idx) => canonicalView.setBigUint64(idx * 8, f, true));
    const hex = `0x${Array.from(canonicalBytes, b => b.toString(16).padStart(2, '0')).join('')}`;
    return track({
      serialize: () => Uint8Array.from(canonicalBytes),
      toHex: () => hex,
      toFelts: () => felts.map(f => makeFelt(f))
    });
  };

  const makePublicKey = (schemeTag: number, rawBytes: Uint8Array) =>
    track({
      serialize: () => Uint8Array.from([schemeTag, ...rawBytes]),
      toCommitment: () => makeWord(hash(Uint8Array.from([schemeTag, ...rawBytes])))
    });

  const makeSecretKey = (schemeTag: number, rawSecret: Uint8Array) => {
    const rawPub =
      schemeTag === ECDSA
        ? curve.getPublicKey(rawSecret.subarray(0, 32), true)
        : (() => {
            const out = new Uint8Array(897);
            out.set(hash(rawSecret), 0);
            out[896] = rawSecret[0] ?? 1;
            return out;
          })();
    return track({
      serialize: () => Uint8Array.from([schemeTag, ...rawSecret]),
      publicKey: () => {
        if (mockOverrideDerivedPublicKeyHex) {
          const overrideBytes = Uint8Array.from(Buffer.from(mockOverrideDerivedPublicKeyHex, 'hex'));
          mockOverrideDerivedPublicKeyHex = undefined;
          return makePublicKey(overrideBytes.length === 897 ? FALCON : ECDSA, overrideBytes);
        }
        return makePublicKey(schemeTag, rawPub);
      },
      sign: (word: { serialize: () => Uint8Array }) => {
        const tag = mockOverrideSerializedSigTag ?? schemeTag;
        mockOverrideSerializedSigTag = undefined;
        if (schemeTag === ECDSA) {
          const sig = curve.sign(keccak(word.serialize()), rawSecret.subarray(0, 32));
          return track({
            serialize: () => Uint8Array.from([tag, ...sig.toCompactRawBytes(), sig.recovery])
          });
        }
        const sigBody = new Uint8Array(666);
        sigBody.set(hash(Uint8Array.from([...rawSecret, ...word.serialize()])), 0);
        return track({
          serialize: () => Uint8Array.from([tag, ...sigBody])
        });
      },
      getEcdsaK256KeccakSecretKeyAsFelts: () => {
        if (schemeTag !== ECDSA) {
          throw new Error('not an ECDSA key');
        }
        return [];
      }
    });
  };

  const makeAccountIdHandle = (idStr: string) => {
    const clean = idStr.split('_')[0] ?? idStr;
    return track({
      toString: () => clean,
      prefix: () => makeFelt(123n),
      suffix: () => makeFelt(456n)
    });
  };

  return {
    ...base,
    AuthSecretKey: {
      deserialize: (bytes: Uint8Array) => {
        const tag = bytes[0];
        if (tag === ECDSA && bytes.length === 33) return makeSecretKey(ECDSA, Uint8Array.from(bytes.subarray(1)));
        if (tag === FALCON && bytes.length > 33) return makeSecretKey(FALCON, Uint8Array.from(bytes.subarray(1)));
        throw new Error('unsupported secret key');
      },
      ecdsaWithRNG: (seed: Uint8Array) => makeSecretKey(ECDSA, hash(Uint8Array.from(seed)))
    },
    PublicKey: {
      deserialize: (bytes: Uint8Array) => makePublicKey(bytes[0]!, Uint8Array.from(bytes.subarray(1)))
    },
    Word: {
      deserialize: (bytes: Uint8Array) => makeWord(bytes),
      fromHex: (hex: string) => {
        const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
        return makeWord(Uint8Array.from(Buffer.from(clean.padStart(64, '0'), 'hex')));
      }
    },
    Felt: function Felt(value: bigint) {
      return makeFelt(value);
    },
    FeltArray: function FeltArray(elements: Array<{ asInt: () => bigint }>) {
      for (const el of elements) mockLiveHandles.delete(el);
      return track({ elements });
    },
    Rpo256: {
      // As the SDK's WASM glue does, the hash takes ownership of the array: a later `free()` on it throws.
      hashElements: (array: { elements: Array<{ asInt: () => bigint }>; free: () => void }) => {
        mockLiveHandles.delete(array);
        array.free = () => {
          throw new Error('null pointer passed to rust');
        };
        const bytes = new Uint8Array(8 * array.elements.length);
        const view = new DataView(bytes.buffer);
        array.elements.forEach((el, i) => view.setBigUint64(8 * i, el.asInt(), true));
        return makeWord(hash(bytes));
      }
    },
    AccountId: {
      fromHex: (hex: string) => makeAccountIdHandle(`mtst1${hex.slice(2, 10)}`)
    },
    Address: {
      fromBech32: (bech32: string) => {
        const addrHandle = track({
          accountId: () => makeAccountIdHandle(bech32)
        });
        return addrHandle;
      }
    },
    TransactionSummary: {
      deserialize: (...args: unknown[]) => mockSummaryDeserialize(...args)
    }
  };
});

let currentWasmHold: object | null = null;
const lockLabels: Array<string | undefined> = [];
const mockWithWasmClientLock = jest.fn(async <T>(fn: (hold: object) => Promise<T>, options?: { label?: string }) => {
  if (currentWasmHold !== null) {
    throw new Error(`Nested withWasmClientLock(${options?.label ?? ''}) is non-reentrant`);
  }
  lockLabels.push(options?.label);
  const hold = {};
  currentWasmHold = hold;
  try {
    return await fn(hold);
  } finally {
    if (currentWasmHold === hold) currentWasmHold = null;
  }
});

jest.mock('../sdk/miden-client', () => ({
  getMidenClient: async () => ({
    network: 'devnet',
    syncState: async () => {},
    client: {
      accounts: { insert: async () => {} },
      keystore: { insert: async () => {}, remove: async () => {}, getAccountId: async () => null }
    }
  }),
  installRealmKeystore: jest.fn(),
  uninstallRealmKeystore: jest.fn(),
  isRealmKeystoreInstalled: () => true,
  getCurrentWasmLockHold: () => currentWasmHold,
  assertWasmHoldCurrent: jest.fn(),
  withWasmClientLock: <T>(fn: (hold: object) => Promise<T>, options?: { label?: string }) =>
    mockWithWasmClientLock(fn, options),
  resetMidenClient: async () => {},
  runWhenClientIdle: () => {},
  retireWasmClientForUnheldTrap: jest.fn()
}));

jest.mock('../sdk/helpers', () => {
  const accountIdFromRef = (id: string) => {
    const clean = id.split('_')[0] ?? id;
    const handle = {
      toString: () => clean,
      prefix: () => {
        const felt = {
          asInt: () => 123n,
          free: () => mockLiveHandles.delete(felt)
        };
        mockLiveHandles.add(felt);
        return felt;
      },
      suffix: () => {
        const felt = {
          asInt: () => 456n,
          free: () => mockLiveHandles.delete(felt)
        };
        mockLiveHandles.add(felt);
        return felt;
      },
      free: () => mockLiveHandles.delete(handle)
    };
    mockLiveHandles.add(handle);
    return handle;
  };
  return {
    accountIdStringToSdk: accountIdFromRef,
    accountRefToSdk: accountIdFromRef,
    getBech32AddressFromAccountId: (id: unknown) => String(id),
    sameWalletAccountId: (a: string, b: string) => (a.split('_')[0] ?? a) === (b.split('_')[0] ?? b)
  };
});

jest.mock('lib/miden/sdk/normalize-miden-address', () => ({
  normalizeMidenAddress: (addr: string) => addr.trim()
}));

jest.mock('../guardian/account', () => ({
  fetchGuardianCreateKey: async () => ({ guardianEndpoint: '', guardianCommitment: '', rateLimitBudgetLeftMs: 0 }),
  registerGuardianAccount: async () => {},
  resolveGuardianEndpoint: () => undefined
}));

jest.mock('lib/miden/reset', () => {
  const actual = jest.requireActual<typeof import('lib/miden/reset')>('lib/miden/reset');
  return {
    PRESERVED_STORAGE_KEYS: actual.PRESERVED_STORAGE_KEYS,
    SETUP_WIPE_KEPT_KEYS: actual.SETUP_WIPE_KEPT_KEYS,
    clearStorage: jest.fn(async () => {})
  };
});

const mockSignWithHotKey = jest.fn();
jest.mock('lib/secure-hot-key/hotKeyPlugin', () => ({
  HotKey: {
    signWithHotKey: (...args: unknown[]) => mockSignWithHotKey(...args)
  }
}));

jest.mock('lib/platform', () => ({
  isExtension: jest.fn(() => true),
  isDesktop: jest.fn(() => false),
  isMobile: jest.fn(() => false),
  isIOS: jest.fn(() => false),
  isAndroid: jest.fn(() => false)
}));

jest.mock('lib/i18n', () => ({
  getMessage: jest.fn((key: string) => key)
}));

const ck = (id: string) => `vault_${id}`;
const KEYS = {
  accounts: ck('accounts'),
  accAuthSecretKey: (id: string) => `${ck('accauthsecretkey')}_${id}`,
  accColdSecretKey: (id: string) => `${ck('accouldsecretkey')}_${id}`
};

const VALID_MULTISIG_ID = 'mtst1ap32p23354g7sqqpq7g4369p555qqqqz7g5';
const VALID_GUARDIAN_ADDR = 'mtst1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
const VALID_SINGLE_ADDR = 'mtst1ap32p23354g7sqqpq7g4369p555qqqqs888';
const OTHER_WALLET_ADDR = 'mtst1ap32p23354g7sqqpq7g4369p555qqqqs999';
const SESSION_PUB_HEX = `0x02${'11'.repeat(32)}`;
const GUARDIAN_COMMIT_HEX = `0x${'22'.repeat(32)}`;
const GUARDIAN_ENDPOINT = 'https://guardian-testnet.openzeppelin.com';
const ORIGIN = 'https://multisig.openzeppelin.com';

function createEcdsaKeyPair(seedByte: number) {
  const scalar = new Uint8Array(32).fill(seedByte);
  const pubRaw = secp256k1.getPublicKey(scalar, true);
  const serializedSecretHex = bytesToHex(Uint8Array.from([0x01, ...scalar]));
  const pubHex = bytesToHex(pubRaw);
  const pub = PublicKey.deserialize(Uint8Array.from([0x01, ...pubRaw]));
  const comm = pub.toCommitment();
  const commitmentHex = comm.toHex();
  const commitmentB64 = u8ToB64(comm.serialize());
  comm.free();
  pub.free();
  return { serializedSecretHex, pubHex, commitmentHex, commitmentB64 };
}

function createFalconKeyPair(seedByte: number) {
  const secretRaw = new Uint8Array(1025).fill(seedByte);
  const serializedSecretBytes = Uint8Array.from([0x02, ...secretRaw]);
  const sk = AuthSecretKey.deserialize(serializedSecretBytes);
  const pub = sk.publicKey();
  const pubHex = bytesToHex(pub.serialize().slice(1));
  const comm = pub.toCommitment();
  const commitmentHex = comm.toHex();
  const commitmentB64 = u8ToB64(comm.serialize());
  comm.free();
  pub.free();
  sk.free();
  return {
    serializedSecretHex: bytesToHex(serializedSecretBytes),
    pubHex,
    commitmentHex,
    commitmentB64
  };
}

function makeFakeSummary(accountIdStr: string) {
  const summaryWordBytes = Uint8Array.from(sha256(new TextEncoder().encode(accountIdStr)));
  const trackedSummary = {
    accountDelta: () => {
      const id = {
        toString: () => accountIdStr,
        free: () => mockLiveHandles.delete(id)
      };
      mockLiveHandles.add(id);
      const delta = {
        id: () => id,
        free: () => mockLiveHandles.delete(delta)
      };
      mockLiveHandles.add(delta);
      return delta;
    },
    toCommitment: () => Word.deserialize(summaryWordBytes),
    free: () => mockLiveHandles.delete(trackedSummary)
  };
  mockLiveHandles.add(trackedSummary);
  return trackedSummary;
}

describe('Vault cosign methods (signGuardianAuth & signMultisigProposal)', () => {
  let vaultKey: CryptoKey;
  let vault: Vault;
  let guardianEcdsaKeys: ReturnType<typeof createEcdsaKeyPair>;
  let guardianFalconKeys: ReturnType<typeof createFalconKeyPair>;
  let singleEcdsaKeys: ReturnType<typeof createEcdsaKeyPair>;
  let singleFalconKeys: ReturnType<typeof createFalconKeyPair>;
  let guardianColdKeys: ReturnType<typeof createEcdsaKeyPair>;

  beforeEach(async () => {
    for (const k of Object.keys(memoryStore)) delete memoryStore[k];
    mockLiveHandles.clear();
    mockOverrideSerializedSigTag = undefined;
    mockOverrideDerivedPublicKeyHex = undefined;
    jest.clearAllMocks();

    guardianEcdsaKeys = createEcdsaKeyPair(0x31);
    guardianColdKeys = createEcdsaKeyPair(0x32);
    guardianFalconKeys = createFalconKeyPair(0x41);
    singleEcdsaKeys = createEcdsaKeyPair(0x51);
    singleFalconKeys = createFalconKeyPair(0x61);
    mockLiveHandles.clear();

    const accounts: WalletAccount[] = [
      {
        name: 'Guardian ECDSA',
        publicKey: `${VALID_GUARDIAN_ADDR}_e1`,
        type: WalletType.Guardian,
        authScheme: 'ecdsa',
        hdIndex: 0,
        isPublic: true,
        hotPublicKey: guardianEcdsaKeys.pubHex,
        coldPublicKey: guardianColdKeys.pubHex
      },
      {
        name: 'Guardian Falcon',
        publicKey: 'mtst1aq22222222222222222222222222222222_f1',
        type: WalletType.Guardian,
        authScheme: 'falcon',
        hdIndex: 1,
        isPublic: true,
        hotPublicKey: guardianFalconKeys.pubHex,
        coldPublicKey: guardianColdKeys.pubHex
      },
      {
        name: 'Single ECDSA',
        publicKey: VALID_SINGLE_ADDR,
        type: WalletType.OnChain,
        authScheme: 'ecdsa',
        hdIndex: 2,
        isPublic: true
      },
      {
        name: 'Single Falcon',
        publicKey: OTHER_WALLET_ADDR,
        type: WalletType.OffChain,
        authScheme: 'falcon',
        hdIndex: 3,
        isPublic: true
      }
    ];

    vaultKey = await Passworder.importVaultKey(Passworder.generateVaultKey());
    const singleEcdsaCommitHex = singleEcdsaKeys.commitmentHex.slice(2).toLowerCase();
    const singleFalconCommitHex = singleFalconKeys.commitmentHex.slice(2).toLowerCase();
    const guardianColdCommitHex = guardianColdKeys.commitmentHex.slice(2).toLowerCase();

    await encryptAndSaveMany(
      [
        [KEYS.accounts, accounts],
        [KEYS.accAuthSecretKey(guardianEcdsaKeys.pubHex), guardianEcdsaKeys.serializedSecretHex],
        [KEYS.accAuthSecretKey(guardianFalconKeys.pubHex), guardianFalconKeys.serializedSecretHex],
        [KEYS.accAuthSecretKey(singleEcdsaCommitHex), singleEcdsaKeys.serializedSecretHex],
        [KEYS.accAuthSecretKey(singleFalconCommitHex), singleFalconKeys.serializedSecretHex],
        [KEYS.accAuthSecretKey(guardianColdCommitHex), guardianColdKeys.serializedSecretHex],
        [KEYS.accColdSecretKey(guardianColdKeys.pubHex), guardianColdKeys.serializedSecretHex]
      ],
      vaultKey
    );
    vault = new Vault(vaultKey);
  });

  describe('signGuardianAuth', () => {
    it('signs all 4 Guardian auth ops for Guardian ECDSA and binds caller origin under WASM lock', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const ops = [
        {
          version: 1 as const,
          kind: 'sessionGrant' as const,
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          grant: {
            signerCommitment: guardianEcdsaKeys.commitmentHex,
            sessionPublicKey: SESSION_PUB_HEX,
            origin: ORIGIN,
            issuedAt: nowSec - 60,
            expiresAt: nowSec + 600,
            guardianCommitment: GUARDIAN_COMMIT_HEX,
            network: 'testnet'
          }
        },
        {
          kind: 'sessionRevokeAll' as const,
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          timestampMs: Date.now()
        },
        {
          kind: 'lookup' as const,
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          keyCommitment: guardianEcdsaKeys.commitmentHex,
          timestampMs: Date.now()
        },
        {
          kind: 'accountRequest' as const,
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          accountId: VALID_MULTISIG_ID,
          timestamp: Date.now(),
          requestPayload: u8ToB64(Buffer.from('{"a":1,"b":2}', 'utf8'))
        }
      ];

      for (const op of ops) {
        mockWithWasmClientLock.mockClear();
        lockLabels.length = 0;
        const handlesBefore = mockLiveHandles.size;
        const res = await vault.signGuardianAuth(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, ORIGIN, op);
        expect(res.scheme).toBe('ecdsa');
        expect(res.publicKey).toBe(u8ToB64(hexToBytes(guardianEcdsaKeys.pubHex)));
        expect(b64ToU8(res.signature)).toHaveLength(65);
        expect(b64ToU8(res.signedCommitment)).toHaveLength(32);
        expect(mockWithWasmClientLock).toHaveBeenCalledTimes(2);
        expect(lockLabels).toEqual(['guardian-auth-digest', 'cosign-hot-word-sign']);
        expect(mockLiveHandles.size - handlesBefore).toBe(0);
      }

      // Mobile native ':' hot key executes HotKey.signWithHotKey outside withWasmClientLock (only digest lock runs).
      const platform = jest.requireMock('lib/platform');
      (platform.isMobile as jest.Mock).mockReturnValue(true);
      (platform.isIOS as jest.Mock).mockReturnValue(true);
      const nativeSigHex = `0x${'ab'.repeat(64)}`;
      mockSignWithHotKey.mockImplementationOnce(async () => {
        expect(currentWasmHold).toBeNull();
        return { signatureHex: nativeSigHex };
      });
      await encryptAndSaveMany([[KEYS.accAuthSecretKey(guardianEcdsaKeys.pubHex), 'se:native-wrapped']], vaultKey);
      mockWithWasmClientLock.mockClear();
      lockLabels.length = 0;
      const nativeRes = await vault.signGuardianAuth(
        VALID_GUARDIAN_ADDR,
        guardianEcdsaKeys.commitmentB64,
        ORIGIN,
        ops[0]!
      );
      expect(nativeRes.signature).toBe(u8ToB64(hexToBytes('ab'.repeat(64))));
      expect(mockSignWithHotKey).toHaveBeenCalledTimes(1);
      expect(mockWithWasmClientLock).toHaveBeenCalledTimes(1);
      expect(lockLabels).toEqual(['guardian-auth-digest']);
      (platform.isMobile as jest.Mock).mockReturnValue(false);
      (platform.isIOS as jest.Mock).mockReturnValue(false);
      await encryptAndSaveMany(
        [[KEYS.accAuthSecretKey(guardianEcdsaKeys.pubHex), guardianEcdsaKeys.serializedSecretHex]],
        vaultKey
      );
    });

    it('signs unwrapped word for Guardian Falcon (omits publicKey, acquires WASM lock for hot commitment & sign)', async () => {
      mockWithWasmClientLock.mockClear();
      lockLabels.length = 0;
      const handlesBefore = mockLiveHandles.size;
      const res = await vault.signGuardianAuth(
        'mtst1aq22222222222222222222222222222222',
        guardianFalconKeys.commitmentB64,
        ORIGIN,
        {
          kind: 'lookup',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: guardianFalconKeys.commitmentHex,
          keyCommitment: guardianFalconKeys.commitmentHex,
          timestampMs: 1_700_000_000_000
        }
      );

      expect(res.scheme).toBe('falcon');
      expect(res.publicKey).toBeUndefined();
      expect(b64ToU8(res.signature)).toHaveLength(666);
      expect(mockWithWasmClientLock).toHaveBeenCalledTimes(2);
      expect(lockLabels).toEqual(['guardian-auth-digest', 'cosign-hot-word-sign']);
      expect(mockLiveHandles.size - handlesBefore).toBe(0);
    });

    it('signs unwrapped word for Single-key ECDSA & Falcon and preserves DAPP_SIGN_RULE on signData', async () => {
      const ecdsaRes = await vault.signGuardianAuth(VALID_SINGLE_ADDR, singleEcdsaKeys.commitmentB64, ORIGIN, {
        kind: 'sessionRevokeAll',
        guardianEndpoint: GUARDIAN_ENDPOINT,
        signerCommitment: singleEcdsaKeys.commitmentHex,
        timestampMs: 1_700_000_000_000
      });
      expect(ecdsaRes.scheme).toBe('ecdsa');
      expect(ecdsaRes.publicKey).toBe(u8ToB64(hexToBytes(singleEcdsaKeys.pubHex)));
      expect(b64ToU8(ecdsaRes.signature)).toHaveLength(65);

      const falconRes = await vault.signGuardianAuth(OTHER_WALLET_ADDR, singleFalconKeys.commitmentB64, ORIGIN, {
        kind: 'lookup',
        guardianEndpoint: GUARDIAN_ENDPOINT,
        signerCommitment: singleFalconKeys.commitmentHex,
        keyCommitment: singleFalconKeys.commitmentHex,
        timestampMs: 1_700_000_000_000
      });
      expect(falconRes.scheme).toBe('falcon');
      expect(falconRes.publicKey).toBeUndefined();
      expect(b64ToU8(falconRes.signature)).toHaveLength(666);
      expect(mockLiveHandles.size).toBe(0);

      // Generic signData('word') for Guardian account still enforces DAPP_SIGN_RULE.
      await expect(
        vault.signData(
          guardianEcdsaKeys.commitmentB64,
          u8ToB64(new Uint8Array(32).fill(7)),
          'word',
          VALID_GUARDIAN_ADDR
        )
      ).rejects.toThrow(DAPP_SIGN_RULE);
    });

    it('rejects self-account accountRequest for both connected account and another wallet account', async () => {
      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          accountId: VALID_GUARDIAN_ADDR,
          timestamp: Date.now()
        })
      ).rejects.toThrow(/wallet account/i);

      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          accountId: OTHER_WALLET_ADDR,
          timestamp: Date.now(),
          requestPayload: ''
        })
      ).rejects.toThrow(/wallet account/i);
    });

    it('rejects key-commitment & digest mismatches, unknown account, missing hot key, and Guardian key isolation', async () => {
      await expect(
        vault.signGuardianAuth('mtst1missing0000000000000000000000000', guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'lookup',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          keyCommitment: guardianEcdsaKeys.commitmentHex,
          timestampMs: Date.now()
        })
      ).rejects.toThrow('Account not found');

      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'sessionRevokeAll',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: `0x${'aa'.repeat(32)}`,
          timestampMs: Date.now()
        })
      ).rejects.toThrow(/does not match/);

      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          signerCommitment: `0x${'aa'.repeat(32)}`,
          accountId: VALID_MULTISIG_ID,
          timestamp: Date.now()
        })
      ).rejects.toThrow(/does not match/);

      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'lookup',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: `0x${'aa'.repeat(32)}`,
          keyCommitment: `0x${'aa'.repeat(32)}`,
          timestampMs: Date.now()
        })
      ).rejects.toThrow(/does not match/);

      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'lookup',
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          keyCommitment: guardianEcdsaKeys.commitmentHex,
          timestampMs: Date.now(),
          digest: `0x${'ff'.repeat(32)}`
        })
      ).rejects.toThrow(/does not match/);

      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, singleEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: singleEcdsaKeys.commitmentHex,
          accountId: VALID_MULTISIG_ID,
          timestamp: Date.now()
        })
      ).rejects.toThrow(/Reconnect the site/i);

      // Single-key path rejects Guardian cold key even if stored in keystore!
      await expect(
        vault.signGuardianAuth(VALID_SINGLE_ADDR, guardianColdKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: guardianColdKeys.commitmentHex,
          accountId: VALID_MULTISIG_ID,
          timestamp: Date.now()
        })
      ).rejects.toThrow(/Guardian account/i);

      await expect(
        vault.signGuardianAuth(VALID_SINGLE_ADDR, 'not-a-commitment', ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: singleEcdsaKeys.commitmentHex,
          accountId: VALID_MULTISIG_ID,
          timestamp: Date.now()
        })
      ).rejects.toThrow('Invalid signing key commitment');

      // Missing hotPublicKey on Guardian account.
      await encryptAndSaveMany(
        [
          [
            KEYS.accounts,
            [
              {
                name: 'No hot key',
                publicKey: VALID_GUARDIAN_ADDR,
                type: WalletType.Guardian,
                authScheme: 'ecdsa',
                hdIndex: 0,
                isPublic: true
              }
            ]
          ]
        ],
        vaultKey
      );
      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          accountId: VALID_MULTISIG_ID,
          timestamp: Date.now()
        })
      ).rejects.toThrow(/no active everyday key/i);
    });

    it('rejects single-key mismatching stored commitment or bad signature tag', async () => {
      // Overwrite stored single-key secret with another scalar under the requested commitment key.
      const otherKeys = createEcdsaKeyPair(0x77);
      mockLiveHandles.clear();
      const singleCommitHex = singleEcdsaKeys.commitmentHex.slice(2).toLowerCase();
      await encryptAndSaveMany([[KEYS.accAuthSecretKey(singleCommitHex), otherKeys.serializedSecretHex]], vaultKey);

      await expect(
        vault.signGuardianAuth(VALID_SINGLE_ADDR, singleEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: singleEcdsaKeys.commitmentHex,
          accountId: VALID_MULTISIG_ID,
          timestamp: Date.now()
        })
      ).rejects.toThrow('Signing key does not match the connected commitment');

      // Restore proper scalar, force mismatched scheme tag in signature.
      await encryptAndSaveMany(
        [[KEYS.accAuthSecretKey(singleCommitHex), singleEcdsaKeys.serializedSecretHex]],
        vaultKey
      );
      mockOverrideSerializedSigTag = 0x02;
      await expect(
        vault.signGuardianAuth(VALID_SINGLE_ADDR, singleEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: singleEcdsaKeys.commitmentHex,
          accountId: VALID_MULTISIG_ID,
          timestamp: Date.now()
        })
      ).rejects.toThrow('Signing key produced an unexpected signature scheme tag');
    });
  });

  describe('signMultisigProposal', () => {
    it('signs valid multisig TransactionSummary and enforces expectedAccountId/commitment/signerCommitment', async () => {
      mockSummaryDeserialize.mockImplementation(() => makeFakeSummary(VALID_MULTISIG_ID));
      const txSummaryB64 = u8ToB64(new Uint8Array([1, 2, 3, 4]));
      const expectedWordHex = Word.deserialize(
        Uint8Array.from(sha256(new TextEncoder().encode(VALID_MULTISIG_ID)))
      ).toHex();
      mockLiveHandles.clear();
      mockWithWasmClientLock.mockClear();
      lockLabels.length = 0;
      mockSummaryDeserialize.mockClear();
      const fetchSpy = jest.spyOn(vault, 'fetchAccounts');

      const res = await vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64, {
        expectedMultisigAccountId: VALID_MULTISIG_ID,
        expectedCommitment: expectedWordHex,
        expectedSignerCommitment: guardianEcdsaKeys.commitmentHex
      });
      expect(res.scheme).toBe('ecdsa');
      expect(res.publicKey).toBe(u8ToB64(hexToBytes(guardianEcdsaKeys.pubHex)));
      expect(b64ToU8(res.signedCommitment)).toHaveLength(32);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(mockSummaryDeserialize).toHaveBeenCalledTimes(1);
      expect(lockLabels).toEqual(['multisig-proposal-summary', 'cosign-hot-word-sign']);
      fetchSpy.mockRestore();

      // Matching single-key Falcon path without options frees 100% of handles.
      mockLiveHandles.clear();
      const singleRes = await vault.signMultisigProposal(
        OTHER_WALLET_ADDR,
        singleFalconKeys.commitmentB64,
        txSummaryB64
      );
      expect(singleRes.scheme).toBe('falcon');
      expect(singleRes.publicKey).toBeUndefined();
      expect(mockLiveHandles.size).toBe(0);
    });

    it('rejects self-account proposals, id/commitment/signerCommitment mismatches, malformed payloads, and WASM traps', async () => {
      const txSummaryB64 = u8ToB64(new Uint8Array([1, 2, 3]));

      mockSummaryDeserialize.mockImplementationOnce(() => makeFakeSummary(VALID_GUARDIAN_ADDR));
      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64)
      ).rejects.toThrow(/wallet account/i);

      mockSummaryDeserialize.mockImplementationOnce(() => makeFakeSummary(OTHER_WALLET_ADDR));
      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64)
      ).rejects.toThrow(/wallet account/i);

      mockSummaryDeserialize.mockImplementationOnce(() => makeFakeSummary(VALID_MULTISIG_ID));
      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64, {
          expectedMultisigAccountId: 'mtst1ap00000000000000000000000000000000'
        })
      ).rejects.toThrow(/does not match/);

      mockSummaryDeserialize.mockImplementationOnce(() => makeFakeSummary(VALID_MULTISIG_ID));
      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64, {
          expectedCommitment: `0x${'ff'.repeat(32)}`
        })
      ).rejects.toThrow(/commitment does not match/i);

      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64, {
          expectedSignerCommitment: `0x${'ee'.repeat(32)}`
        })
      ).rejects.toThrow(/Signer commitment does not match/);

      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, '')
      ).rejects.toThrow('Transaction summary payload is invalid');

      await expect(
        vault.signMultisigProposal(
          VALID_GUARDIAN_ADDR,
          guardianEcdsaKeys.commitmentB64,
          'a'.repeat(MAX_TX_SUMMARY_B64_CHARS + 1)
        )
      ).rejects.toThrow('Transaction summary payload is invalid');

      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, '!!!')
      ).rejects.toThrow('Transaction summary payload is invalid');

      mockSummaryDeserialize.mockImplementationOnce(() => {
        throw new Error('corrupt summary bytes');
      });
      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64)
      ).rejects.toThrow('Transaction summary payload is invalid');

      mockSummaryDeserialize.mockImplementationOnce(() => {
        throw new WebAssembly.RuntimeError('unreachable');
      });
      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64)
      ).rejects.toThrow(WebAssembly.RuntimeError);

      await expect(
        vault.signMultisigProposal(
          'mtst1missing0000000000000000000000000',
          guardianEcdsaKeys.commitmentB64,
          txSummaryB64
        )
      ).rejects.toThrow('Account not found');
    });

    it('throws CosignNotGrantedError on authorization/wallet-state refusals and keeps PublicError on malformed inputs', async () => {
      const txSummaryB64 = u8ToB64(new Uint8Array([1, 2, 3, 4]));
      mockSummaryDeserialize.mockImplementation(() => makeFakeSummary(VALID_MULTISIG_ID));

      // Account missing -> CosignNotGrantedError
      await expect(
        vault.signMultisigProposal(
          'mtst1missing0000000000000000000000000',
          guardianEcdsaKeys.commitmentB64,
          txSummaryB64
        )
      ).rejects.toMatchObject({ name: 'CosignNotGrantedError' });

      // Connected signer commitment mismatch -> CosignNotGrantedError
      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64, {
          expectedSignerCommitment: `0x${'ee'.repeat(32)}`
        })
      ).rejects.toMatchObject({ name: 'CosignNotGrantedError' });

      // Self wallet target -> CosignNotGrantedError
      mockSummaryDeserialize.mockImplementationOnce(() => makeFakeSummary(VALID_GUARDIAN_ADDR));
      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64)
      ).rejects.toMatchObject({ name: 'CosignNotGrantedError' });

      // multisigAccountId mismatch -> CosignNotGrantedError
      mockSummaryDeserialize.mockImplementationOnce(() => makeFakeSummary(VALID_MULTISIG_ID));
      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64, {
          expectedMultisigAccountId: 'mtst1ap00000000000000000000000000000000'
        })
      ).rejects.toMatchObject({ name: 'CosignNotGrantedError' });

      // Guardian signer commitment mismatch / cold key on single-key / missing account / self-target / wrong key -> CosignNotGrantedError
      await expect(
        vault.signGuardianAuth(VALID_SINGLE_ADDR, guardianColdKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: guardianColdKeys.commitmentHex,
          accountId: VALID_MULTISIG_ID,
          timestamp: Date.now()
        })
      ).rejects.toMatchObject({ name: 'CosignNotGrantedError' });
      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, singleEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: singleEcdsaKeys.commitmentHex,
          accountId: VALID_MULTISIG_ID,
          timestamp: Date.now()
        })
      ).rejects.toMatchObject({ name: 'CosignNotGrantedError' });
      await expect(
        vault.signGuardianAuth('mtst1missing0000000000000000000000000', guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'lookup',
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          keyCommitment: guardianEcdsaKeys.commitmentHex,
          timestampMs: Date.now()
        })
      ).rejects.toMatchObject({ name: 'CosignNotGrantedError' });
      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          accountId: VALID_SINGLE_ADDR,
          timestamp: Date.now()
        })
      ).rejects.toMatchObject({ name: 'CosignNotGrantedError' });
      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'lookup',
          signerCommitment: `0x${'22'.repeat(32)}`,
          keyCommitment: `0x${'22'.repeat(32)}`,
          timestampMs: Date.now()
        })
      ).rejects.toMatchObject({ name: 'CosignNotGrantedError' });

      // Single-key scalar mismatch -> CosignNotGrantedError
      const otherScalarKeys = createEcdsaKeyPair(0x78);
      const singleCommitHex = singleEcdsaKeys.commitmentHex.slice(2).toLowerCase();
      await encryptAndSaveMany(
        [[KEYS.accAuthSecretKey(singleCommitHex), otherScalarKeys.serializedSecretHex]],
        vaultKey
      );
      await expect(
        vault.signGuardianAuth(VALID_SINGLE_ADDR, singleEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'accountRequest',
          guardianEndpoint: GUARDIAN_ENDPOINT,
          signerCommitment: singleEcdsaKeys.commitmentHex,
          accountId: VALID_MULTISIG_ID,
          timestamp: Date.now()
        })
      ).rejects.toMatchObject({ name: 'CosignNotGrantedError' });
      await encryptAndSaveMany(
        [[KEYS.accAuthSecretKey(singleCommitHex), singleEcdsaKeys.serializedSecretHex]],
        vaultKey
      );

      // Missing hotPublicKey on Guardian account -> CosignNotGrantedError
      const accountsSnapshot = await vault.fetchAccounts();
      await encryptAndSaveMany([[KEYS.accounts, [{ ...accountsSnapshot[0]!, hotPublicKey: undefined }]]], vaultKey);
      await expect(
        vault.signGuardianAuth(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, ORIGIN, {
          kind: 'lookup',
          signerCommitment: guardianEcdsaKeys.commitmentHex,
          keyCommitment: guardianEcdsaKeys.commitmentHex,
          timestampMs: Date.now()
        })
      ).rejects.toMatchObject({ name: 'CosignNotGrantedError' });
      await encryptAndSaveMany([[KEYS.accounts, accountsSnapshot]], vaultKey);

      // Malformed payload / expectedCommitment mismatch remain plain PublicError (name === 'Error')
      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, '!!!')
      ).rejects.toMatchObject({ name: 'Error' });
      mockSummaryDeserialize.mockImplementationOnce(() => makeFakeSummary(VALID_MULTISIG_ID));
      await expect(
        vault.signMultisigProposal(VALID_GUARDIAN_ADDR, guardianEcdsaKeys.commitmentB64, txSummaryB64, {
          expectedCommitment: `0x${'ff'.repeat(32)}`
        })
      ).rejects.toMatchObject({ name: 'Error' });
    });
  });
});
