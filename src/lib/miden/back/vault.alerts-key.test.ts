import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import { privateKeyToAccount } from 'viem/accounts';

import { encryptAlertPayloadEnvelope } from 'lib/alerts/__tests__/e2ee-test-helper';
import { alertsLoginMessage } from 'lib/alerts/alert-key';
import { ALERTS_STORE_STORAGE_KEY } from 'lib/alerts/constants';
import { fromBase64Url } from 'lib/alerts/crypto';
import { inStorageTurn } from 'lib/miden/front/storage';
import * as Passworder from 'lib/miden/passworder';

import { encryptAndSaveMany, isStored, removeMany, savePlain } from './safe-storage';
import { Vault } from './vault';

const memoryStore: Record<string, unknown> = {};

jest.mock('./safe-storage', () => {
  const actual = jest.requireActual<typeof import('./safe-storage')>('./safe-storage');
  return {
    ...actual,
    encryptAndSaveMany: jest.fn(actual.encryptAndSaveMany),
    isStored: jest.fn(actual.isStored)
  };
});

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

const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
const EXPECTED_ALERTS_PUBLIC_KEY = '035d44006f08d7091f5e1acff3b2666880c351a6e3fca3ce73f507ee8c52f57783';
const TEST_ACC_PUB = 'mtst1qre9z4example0000000000000000000000000000000';
const TEST_EVM_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

function openTestVault(vaultKey: CryptoKey): Vault {
  return new (Vault as unknown as new (key: CryptoKey) => Vault)(vaultKey);
}

async function prepareVault(withMnemonic: boolean): Promise<CryptoKey> {
  for (const key of Object.keys(memoryStore)) delete memoryStore[key];
  const vaultKeyBytes = Passworder.generateVaultKey();
  const vaultKey = await Passworder.importVaultKey(vaultKeyBytes);
  await savePlain('vault_key_password', await Passworder.encryptVaultKeyWithPassword(vaultKeyBytes, 'TestPw123!'));
  const evmAddr = privateKeyToAccount(TEST_EVM_KEY).address.toLowerCase();
  const entries: Array<[string, unknown]> = [
    ['vault_check', withMnemonic ? TEST_MNEMONIC : 'sentinel'],
    [
      'vault_accounts',
      [{ publicKey: TEST_ACC_PUB, evmAddress: evmAddr, hdIndex: 0, name: 'Main', type: 0, isPublic: false }]
    ]
  ];
  if (withMnemonic) entries.push(['vault_mnemonic', TEST_MNEMONIC]);
  await encryptAndSaveMany(entries, vaultKey);
  await savePlain('vault_curraccpubkey', TEST_ACC_PUB);
  await savePlain('vault_ownmnemonic', false);
  return vaultKey;
}

async function makeVault(withMnemonic: boolean): Promise<Vault> {
  return openTestVault(await prepareVault(withMnemonic));
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function pauseFirstSlotRead(slot: string) {
  const firstRead = signal();
  const secondRead = signal();
  const release = signal();
  const readStored = jest.requireActual<typeof import('./safe-storage')>('./safe-storage').isStored;
  let reads = 0;
  const mockedRead = jest.mocked(isStored);
  mockedRead.mockImplementation(async key => {
    if (key !== slot) return readStored(key);
    const read = ++reads;
    const present = await readStored(key);
    if (read === 1) {
      firstRead.resolve();
      await release.promise;
    } else if (read === 2) {
      secondRead.resolve();
    }
    return present;
  });
  return {
    firstRead,
    secondRead,
    release,
    reads: () => reads,
    restore: () => mockedRead.mockImplementation(readStored)
  };
}

describe('Vault alerts identity key derivation & seedless persistence', () => {
  it('derives deterministic SLIP-0010 alerts key distinct from syncKey, signs login challenges, and survives seed removal', async () => {
    const vault = await makeVault(true);
    expect(await isStored('vault_alertssecretkey')).toBe(false);

    const keysBefore = Object.keys(memoryStore).length;
    const pub = await vault.alertsPublicKey();
    expect(pub).toBe(EXPECTED_ALERTS_PUBLIC_KEY);
    expect(pub).not.toBe(await vault.syncPublicKey());
    // Both alertssecretkey and syncsecretkey persisted into encrypted storage
    expect(Object.keys(memoryStore).length).toBe(keysBefore + 2);

    const msg = alertsLoginMessage('nonce_v1', pub!);
    const sigHex = await vault.signWithAlertsKey(msg);
    expect(sigHex).toHaveLength(128);
    expect(secp256k1.verify(hexToBytes(sigHex!), sha256(utf8ToBytes(msg)), hexToBytes(pub!), { lowS: true })).toBe(
      true
    );

    // Remove encrypted mnemonic directly and verify cached alerts key still returns deterministic pubkey
    await removeMany(['vault_mnemonic']);
    expect(await vault.fetchSeedPhraseStatus()).toBe('unavailable');
    expect(await vault.alertsPublicKey()).toBe(EXPECTED_ALERTS_PUBLIC_KEY);
    expect(await vault.signWithAlertsKey(msg)).toBeTruthy();
  });

  it('generates and persists a stable CSPRNG identity key and E2EE keypair safely even under concurrent calls on seedless wallets', async () => {
    const seedlessVault = await makeVault(false);
    expect(await seedlessVault.fetchSeedPhraseStatus()).toBe('unavailable');

    const [pub1, pub2, e2ee1, e2ee2] = await Promise.all([
      seedlessVault.alertsPublicKey(),
      seedlessVault.alertsPublicKey(),
      seedlessVault.alertsE2eePublicKey(),
      seedlessVault.alertsE2eePublicKey()
    ]);
    expect(pub1).toMatch(/^(?:02|03)[0-9a-f]{64}$/);
    expect(pub1).toBe(pub2);
    expect(e2ee1).toBeTruthy();
    expect(e2ee1).toBe(e2ee2);

    const ctx = { profileId: 'prof_seedless', deviceId: 'dev_seedless', eventId: 'evt_seedless' };
    const sealed = encryptAlertPayloadEnvelope(
      { detailedTitle: 'BTC margin caution', route: '/perps/position/BTC?action=add-margin' },
      fromBase64Url(e2ee1!),
      ctx
    );
    expect(await seedlessVault.decryptAlertEnvelope(sealed, ctx)).toEqual({
      detailedTitle: 'BTC margin caution',
      route: '/perps/position/BTC?action=add-margin'
    });

    const msg = alertsLoginMessage('nonce_hot', pub1!);
    const sigHex = await seedlessVault.signWithAlertsKey(msg);
    expect(secp256k1.verify(hexToBytes(sigHex!), sha256(utf8ToBytes(msg)), hexToBytes(pub1!), { lowS: true })).toBe(
      true
    );
  });

  it('returns the same first E2EE key from overlapping Vault instances', async () => {
    const vaultKey = await prepareVault(false);
    const first = openTestVault(vaultKey);
    const second = openTestVault(vaultKey);
    const read = pauseFirstSlotRead('vault_alertse2eesecretkey');
    try {
      const firstKey = first.alertsE2eePublicKey();
      await read.firstRead.promise;
      const secondKey = second.alertsE2eePublicKey();
      // With shared serialization, the second caller waits before reading the slot.
      if (read.reads() > 1) await read.secondRead.promise;
      read.release.resolve();

      const advertised = await Promise.all([firstKey, secondKey]);
      expect(advertised.every(Boolean)).toBe(true);
      expect(new Set(advertised).size).toBe(1);
      expect(await openTestVault(vaultKey).alertsE2eePublicKey()).toBe(advertised[0]);
    } finally {
      read.release.resolve();
      read.restore();
    }
  });

  it('preserves the phrase-derived identity when seed removal overlaps its first use', async () => {
    const vaultKey = await prepareVault(true);
    const background = openTestVault(vaultKey);
    const seedRemoval = openTestVault(vaultKey);
    const read = pauseFirstSlotRead('vault_alertssecretkey');
    try {
      const pending = background.alertsPublicKey();
      await read.firstRead.promise;
      const retained = seedRemoval.alertsPublicKey().then(async key => {
        await encryptAndSaveMany([['vault_seedremoval', { status: 'removing', recoveryPublicKeys: [] }]], vaultKey);
        await removeMany(['vault_mnemonic']);
        return key;
      });
      if (read.reads() > 1) await retained;
      read.release.resolve();

      const [advertisedKey, retainedKey] = await Promise.all([pending, retained]);
      expect(retainedKey).toBeTruthy();
      expect(await seedRemoval.fetchSeedPhraseStatus()).toBe('removing');
      expect(advertisedKey === retainedKey).toBe(true);
      expect(await openTestVault(vaultKey).alertsPublicKey()).toBe(retainedKey);
    } finally {
      read.release.resolve();
      read.restore();
    }
  });

  it.each([
    { label: 'E2EE', slot: 'vault_alertse2eesecretkey', getKey: (vault: Vault) => vault.alertsE2eePublicKey() },
    { label: 'identity', slot: 'vault_alertssecretkey', getKey: (vault: Vault) => vault.alertsPublicKey() }
  ])('waits for the authenticated $label key write before replacing the vault', async ({ slot, getKey }) => {
    const stale = await makeVault(false);
    const reachedWrite = signal();
    const releaseWrite = signal();
    const save = jest.mocked(encryptAndSaveMany);
    const writeStored = jest.requireActual<typeof import('./safe-storage')>('./safe-storage').encryptAndSaveMany;
    save.mockImplementation(async (entries, key) => {
      if (entries.some(([name]) => name === slot)) {
        reachedWrite.resolve();
        await releaseWrite.promise;
      }
      return writeStored(entries, key);
    });
    const oldKey = getKey(stale);
    await reachedWrite.promise;

    const wipeStarted = jest.fn();
    const replacement = inStorageTurn(ALERTS_STORE_STORAGE_KEY, () => {
      wipeStarted();
      return makeVault(false);
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(wipeStarted).not.toHaveBeenCalled();

      releaseWrite.resolve();
      expect(await oldKey).toBeTruthy();
      const current = await replacement;
      expect(wipeStarted).toHaveBeenCalledTimes(1);
      expect(await isStored(slot)).toBe(false);
      await expect(getKey(stale)).rejects.toThrow();
      expect(await isStored(slot)).toBe(false);
      expect(await getKey(current)).toBeTruthy();
    } finally {
      releaseWrite.resolve();
      await Promise.allSettled([oldKey, replacement]);
      save.mockImplementation(writeStored);
    }
  });
});
