import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import { privateKeyToAccount } from 'viem/accounts';

import { encryptAlertPayloadEnvelope } from 'lib/alerts/__tests__/e2ee-test-helper';
import { alertsLoginMessage, alertsPublicKeyHex, deriveAlertsSecretKey } from 'lib/alerts/alert-key';
import { fromBase64Url } from 'lib/alerts/crypto';
import * as Passworder from 'lib/miden/passworder';

import { encryptAndSaveMany, removeMany, savePlain } from './safe-storage';
import { Vault } from './vault';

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

const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
const TEST_ACC_PUB = 'mtst1qre9z4example0000000000000000000000000000000';
const TEST_EVM_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

async function makeVault(withMnemonic: boolean): Promise<Vault> {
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
  return new (Vault as unknown as new (key: CryptoKey) => Vault)(vaultKey);
}

describe('Vault alerts identity key derivation & seedless persistence', () => {
  it('derives deterministic SLIP-0010 alerts key distinct from syncKey, signs login challenges, and survives seed removal', async () => {
    const vault = await makeVault(true);
    const derived = deriveAlertsSecretKey(TEST_MNEMONIC);
    const expectedPub = alertsPublicKeyHex(derived);
    derived.fill(0);

    const keysBefore = Object.keys(memoryStore).length;
    const pub = await vault.alertsPublicKey();
    expect(pub).toBe(expectedPub);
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
    expect(await vault.alertsPublicKey()).toBe(expectedPub);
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
});
