import type { ClaimPacketSecretBundle } from 'lib/miden/claim-links/types';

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

jest.mock('../sdk/miden-client', () => ({
  getMidenClient: jest.fn(async () => ({})),
  resetMidenClient: jest.fn(async () => {}),
  installRealmKeystore: jest.fn(),
  uninstallRealmKeystore: jest.fn(),
  isRealmKeystoreInstalled: () => true,
  getCurrentWasmLockHold: () => null,
  assertWasmHoldCurrent: jest.fn(),
  withWasmClientLock: async <T>(fn: () => Promise<T>) => fn(),
  runWhenClientIdle: () => {}
}));
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));

describe('Vault claim packet encrypted secrets', () => {
  beforeEach(() => {
    for (const key of Object.keys(memoryStore)) {
      delete memoryStore[key];
    }
  });

  const makeBundle = (packId: string): ClaimPacketSecretBundle => ({
    packId,
    mode: 'individual',
    network: 'testnet',
    createdAtBlock: 10,
    reclaimHeight: 50,
    senderAccountIdHex: '0x111111111111111111111111111111',
    faucetIdHex: '0x222222222222222222222222222222',
    amounts: ['100', '200'],
    slotKeysHex: ['aa'.repeat(16), 'bb'.repeat(16)],
    createdAt: 1234
  });

  it('encrypts, updates, reads, selectively deletes, and clears ClaimPacketSecretBundles under vaultKey', async () => {
    const aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const vault = new Vault(aesKey);
    const b1 = makeBundle('pack-1');
    const b2 = makeBundle('pack-2');

    expect(await vault.getClaimPacketSecret('missing')).toBeNull();
    await vault.clearAllClaimPacketSecrets();

    await vault.saveClaimPacketSecret(b1);
    await vault.saveClaimPacketSecret(b1); // idempotent update keeps pack-1 once
    await vault.saveClaimPacketSecret(b2);

    // Ensure ciphertext in backing storage does not leak plaintext hex keys
    const serialized = JSON.stringify(memoryStore);
    expect(serialized).not.toContain('aa'.repeat(16));
    expect(serialized).not.toContain('bb'.repeat(16));

    expect(await vault.getClaimPacketSecret('pack-1')).toEqual(b1);
    expect(await vault.getClaimPacketSecret('pack-2')).toEqual(b2);

    // Deleting one when another remains keeps the remaining bundle accessible
    await vault.deleteClaimPacketSecret('pack-1');
    expect(await vault.getClaimPacketSecret('pack-1')).toBeNull();
    expect(await vault.getClaimPacketSecret('pack-2')).toEqual(b2);

    // Deleting the last one cleans up the id list cleanly
    await vault.deleteClaimPacketSecret('pack-2');
    expect(await vault.getClaimPacketSecret('pack-2')).toBeNull();

    // Deleting when ids key is absent is a safe no-op
    await vault.deleteClaimPacketSecret('pack-missing');

    await vault.saveClaimPacketSecret(b1);
    await vault.clearAllClaimPacketSecrets();
    expect(await vault.getClaimPacketSecret('pack-1')).toBeNull();
  });
});
