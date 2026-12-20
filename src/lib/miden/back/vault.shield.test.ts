/**
 * @jest-environment node
 */
import {
  encodeFunctionData,
  erc20Abi,
  recoverMessageAddress,
  recoverTypedDataAddress,
  type Address,
  type Hex
} from 'viem';

import { STANDARD_NONCE_KEY, batchNonceOf } from 'lib/evm-relay/batch';
import { RELAY_RESUME_GRACE_SECONDS } from 'lib/evm-relay/submit';
import * as Passworder from 'lib/miden/passworder';
import { deriveClientSeed } from 'lib/miden/sdk/derive-seed';
import { deriveShieldBurnerKey } from 'lib/miden/shield-key/derive';
import type { RelayChainConfig } from 'lib/remote-config/schema';
import { WalletType } from 'screens/onboarding/types';

import { PublicError } from './defaults';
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

const mockCreateMidenWallet = jest.fn(async (_walletType: unknown, seed: Uint8Array) => {
  return `0xtransit_${Buffer.from(seed.slice(0, 4)).toString('hex')}`;
});
const mockImportPublic = jest.fn<Promise<string>, []>(async () => {
  throw Object.assign(new Error('account with id 0x01 not found on the network'), {
    code: 'ACCOUNT_NOT_FOUND_ON_CHAIN'
  });
});
const mockGetMidenClient = jest.fn(async () => ({
  network: 'testnet',
  isDisposed: false,
  importPublicMidenWalletFromSeed: mockImportPublic,
  createMidenWallet: mockCreateMidenWallet,
  client: { keystore: { remove: jest.fn(), getAccountId: jest.fn(async () => null) } }
}));
let activeWasmHold: unknown = null;
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: () => mockGetMidenClient(),
  resetMidenClient: jest.fn(async () => {}),
  installRealmKeystore: jest.fn(),
  uninstallRealmKeystore: jest.fn(),
  isRealmKeystoreInstalled: () => true,
  getCurrentWasmLockHold: () => activeWasmHold,
  assertWasmHoldCurrent: (hold: unknown) => {
    if (!activeWasmHold || hold !== activeWasmHold) {
      throw new Error('Wasm lock hold mismatch');
    }
  },
  withWasmClientLock: async <T>(fn: (hold: unknown) => Promise<T>) => {
    const hold = {};
    activeWasmHold = hold;
    try {
      return await fn(hold);
    } finally {
      if (activeWasmHold === hold) activeWasmHold = null;
    }
  },
  runWhenClientIdle: () => {}
}));
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));

const shieldBurnerRows = new Map<string, Record<string, unknown>>();
let pendingShieldJob: Record<string, unknown> | undefined;
jest.mock('lib/miden/repo', () => ({
  transactions: {
    where: () => ({ anyOf: () => ({ filter: () => ({ limit: () => ({ toArray: async () => [] }) }) }) }),
    filter: () => ({ toArray: async () => [] })
  },
  perpsTransfers: { filter: () => ({ first: async () => undefined }), clear: async () => {} },
  predictionsTransfers: { filter: () => ({ first: async () => undefined }), clear: async () => {} },
  shieldBurners: {
    put: async (row: Record<string, unknown>) => {
      shieldBurnerRows.set(String(row.origin), row);
    }
  },
  shieldRelayJobs: {
    filter: (fn: (row: Record<string, unknown>) => boolean) => ({
      first: async () => (pendingShieldJob && fn(pendingShieldJob) ? pendingShieldJob : undefined)
    })
  }
}));

const TEST_ROOT_EVM_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TEST_ACC_PUB = '0xshieldacct0001';
const TEST_PASSWORD = 'correct-horse-battery';
const CALIBUR: Address = '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00';
const EXECUTOR: Address = '0x4444444444444444444444444444444444444444';
const ROUTER: Address = '0x3333333333333333333333333333333333333333';
const USDC_BASE: Address = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

const BASE_RELAY: RelayChainConfig = {
  key: 'base',
  chainId: 8453,
  executor: EXECUTOR,
  calibur: {
    address: CALIBUR,
    runtimeHash: '0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4',
    domainName: 'Calibur',
    domainVersion: '1.0.0'
  },
  maxFeeMicroUsd: 500_000
};

async function createSeededVault(): Promise<Vault> {
  for (const k of Object.keys(memoryStore)) delete memoryStore[k];
  shieldBurnerRows.clear();
  pendingShieldJob = undefined;
  mockCreateMidenWallet.mockClear();
  mockImportPublic.mockClear();

  const vaultKeyBytes = Passworder.generateVaultKey();
  const vaultKey = await Passworder.importVaultKey(vaultKeyBytes);
  await savePlain('vault_key_password', await Passworder.encryptVaultKeyWithPassword(vaultKeyBytes, TEST_PASSWORD));
  const evmAddress = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address;
  const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
  await encryptAndSaveMany(
    [
      ['vault_check', mnemonic],
      ['vault_mnemonic', mnemonic],
      [
        'vault_accounts',
        [
          {
            type: WalletType.OnChain,
            name: 'Account 1',
            publicKey: TEST_ACC_PUB,
            isPublic: true,
            hdIndex: 0,
            authScheme: 'ecdsa',
            evmAddress,
            relayEvmAddress: evmAddress
          }
        ]
      ],
      [`vault_accevmsecretkey_${evmAddress.toLowerCase()}`, TEST_ROOT_EVM_KEY]
    ],
    vaultKey
  );
  await savePlain('vault_curraccpubkey', TEST_ACC_PUB);
  await savePlain('vault_ownmnemonic', false);
  return new (Vault as unknown as new (key: CryptoKey) => Vault)(vaultKey);
}

describe('Vault Burner Shield & Gated Transit Ring', () => {
  it('derives sticky per-origin burners over AccEvmSecretKey, rotates epochs, retires cleanly, and works seedless', async () => {
    const vault = await createSeededVault();
    const uni = await vault.getOrCreateShieldBurner(TEST_ACC_PUB, 'https://App.Uniswap.org/swap', 8453);
    expect(uni.origin).toBe('https://app.uniswap.org');
    expect(uni.siteIndex).toBe(0);
    expect(uni.epoch).toBe(0);
    expect(uni.address).toBe(deriveShieldBurnerKey(TEST_ROOT_EVM_KEY, 0, 0).address);
    expect(shieldBurnerRows.get('https://app.uniswap.org')?.address).toBe(uni.address);

    const aero = await vault.getOrCreateShieldBurner(TEST_ACC_PUB, 'https://aerodrome.finance', 8453, 'oneshot');
    expect(aero.siteIndex).toBe(1);
    expect(aero.mode).toBe('oneshot');

    const rotated = await vault.rotateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453);
    expect(rotated.siteIndex).toBe(0);
    expect(rotated.epoch).toBe(1);
    expect(rotated.address).toBe(deriveShieldBurnerKey(TEST_ROOT_EVM_KEY, 0, 1).address);

    const activeOnly = await vault.listShieldBurners(TEST_ACC_PUB, false);
    expect(activeOnly.map(b => b.address)).toHaveLength(2);
    const withRetired = await vault.listShieldBurners(TEST_ACC_PUB, true);
    expect(withRetired.some(b => b.address === uni.address && typeof b.retiredAt === 'number')).toBe(true);

    // Simulate removeSeedPhrase deleting vault_mnemonic while keeping AccEvmSecretKey intact.
    await removeMany(['vault_mnemonic']);
    const signed = await vault.signShieldPersonalMessage(TEST_ACC_PUB, 'https://app.uniswap.org', 'hello shield');
    expect(signed.address).toBe(rotated.address);
    expect(signed.signature).toBe(signed.erc1271Signature);
    expect(signed.signature).toMatch(/^0x[0-9a-fA-F]{130}$/);
  });

  it('enforces batch signing rules and SIWE / Calibur typed-data protections inside Vault', async () => {
    const vault = await createSeededVault();
    const burner = await vault.getOrCreateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453);
    const now = Math.floor(Date.now() / 1000);
    const salt = `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex;

    const batchRes = await vault.signShieldEvmOp(TEST_ACC_PUB, 'https://app.uniswap.org', BASE_RELAY, {
      op: 'batch',
      chainId: 8453,
      calls: [
        {
          to: USDC_BASE,
          value: '0',
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROUTER, 500n] })
        }
      ],
      batchNonce: batchNonceOf(0n, STANDARD_NONCE_KEY).toString(),
      salt,
      deadline: now + 600
    });
    expect(batchRes.op).toBe('batch');

    await expect(
      vault.signShieldPersonalMessage(TEST_ACC_PUB, 'https://app.uniswap.org', '0x05abcdef')
    ).rejects.toThrow(PublicError);

    await expect(
      vault.signShieldTypedData(TEST_ACC_PUB, 'https://app.uniswap.org', 8453, {
        domain: { name: 'Calibur', version: '1.0.0', chainId: 8453, verifyingContract: burner.address },
        types: { SignedBatchedCall: [{ name: 'nonce', type: 'uint256' }] },
        primaryType: 'SignedBatchedCall',
        message: { nonce: '0' }
      })
    ).rejects.toThrow(PublicError);

    const permitSig = await vault.signShieldTypedData(TEST_ACC_PUB, 'https://app.uniswap.org', 8453, {
      domain: {
        name: 'Permit2',
        version: '1',
        chainId: 8453,
        verifyingContract: '0x000000000022d473030f116ddee9f6b43ac78ba3'
      },
      types: { PermitSingle: [{ name: 'spender', type: 'address' }] },
      primaryType: 'PermitSingle',
      message: { spender: ROUTER }
    });
    const recovered = await recoverTypedDataAddress({
      domain: {
        name: 'Permit2',
        version: '1',
        chainId: 8453,
        verifyingContract: '0x000000000022d473030f116ddee9f6b43ac78ba3'
      },
      types: { PermitSingle: [{ name: 'spender', type: 'address' }] },
      primaryType: 'PermitSingle',
      message: { spender: ROUTER },
      signature: permitSig.erc1271Signature
    });
    expect(recovered.toLowerCase()).toBe(burner.address.toLowerCase());
  });

  it('gates 4-account HD Miden Transit Ring cleanly on seed availability and invite-only mainnet, and guards removeSeedPhrase', async () => {
    const vault = await createSeededVault();

    // Mainnet invite-only -> gracefully disabled without throwing or creating accounts.
    const mainnetStatus = await vault.ensureShieldTransitRing(TEST_ACC_PUB, true);
    expect(mainnetStatus).toEqual({ enabled: false, reason: 'mainnet_invite_only', accounts: [] });
    expect(mockCreateMidenWallet).not.toHaveBeenCalled();

    // Testnet / open network with seed stored -> provisions 4 isolated Transit Ring accounts without polluting fetchAccounts().
    const ring = await vault.ensureShieldTransitRing(TEST_ACC_PUB, false);
    expect(ring.enabled).toBe(true);
    expect(ring.accounts).toHaveLength(4);
    expect(ring.accounts.map(a => a.hdIndex)).toEqual([10_000, 10_001, 10_002, 10_003]);
    expect((await vault.fetchAccounts()).map(a => a.publicKey)).toEqual([TEST_ACC_PUB]);

    // Pending Shield relay job blocks removeSeedPhrase.
    pendingShieldJob = { status: 'pending' };
    await expect(vault.removeSeedPhrase()).rejects.toThrow(PublicError);
    pendingShieldJob = undefined;

    await vault.removeSeedPhrase();
    const afterSeedRemoval = await vault.getShieldTransitRingStatus(TEST_ACC_PUB, false);
    expect(afterSeedRemoval.enabled).toBe(false);
    expect(afterSeedRemoval.reason).toBe('seed_removed');
    expect(afterSeedRemoval.accounts).toHaveLength(4);
    await expect(vault.ensureShieldTransitRing(TEST_ACC_PUB, false)).resolves.toEqual({
      enabled: false,
      reason: 'seed_removed',
      accounts: afterSeedRemoval.accounts
    });
  });

  it('aborts Transit Ring creation if network probe throws non-not-found error', async () => {
    const vault = await createSeededVault();
    mockImportPublic.mockRejectedValueOnce(new Error('ETIMEDOUT network error'));
    await expect(vault.ensureShieldTransitRing(TEST_ACC_PUB, false)).rejects.toThrow();
    expect(mockCreateMidenWallet).not.toHaveBeenCalled();
  });

  it('signs deterministic slot operations via signShieldSlotEvmOp and rejects out-of-bounds slots', async () => {
    const vault = await createSeededVault();
    const previews = await vault.previewShieldAddresses(TEST_ACC_PUB, 3, 1, 3);
    expect(previews.find(p => p.siteIndex === 3 && p.epoch === 2)).toBeDefined();

    const now = Math.floor(Date.now() / 1000);
    const salt = `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex;
    const slotSig = await vault.signShieldSlotEvmOp(TEST_ACC_PUB, 3, 2, BASE_RELAY, {
      op: 'batch',
      chainId: 8453,
      calls: [
        {
          to: USDC_BASE,
          value: '0',
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROUTER, 250n] })
        }
      ],
      batchNonce: batchNonceOf(0n, STANDARD_NONCE_KEY).toString(),
      salt,
      deadline: now + 600
    });
    expect(slotSig.op).toBe('batch');

    await expect(
      vault.signShieldSlotEvmOp(TEST_ACC_PUB, -1, 0, BASE_RELAY, {
        op: 'authorization',
        chainId: 8453,
        nonce: 0
      })
    ).rejects.toThrow(PublicError);

    // Supports previewShieldAddresses with startEpoch >= 10 and updates mode/chainId on active burner reconnect.
    const highEpochPreview = await vault.previewShieldAddresses(TEST_ACC_PUB, 3, 1, 1, 15);
    expect(highEpochPreview).toHaveLength(1);
    expect(highEpochPreview[0]).toMatchObject({ siteIndex: 3, epoch: 15 });

    // Calling getOrCreateShieldBurner on an active burner preserves its existing mode and chainId (eth_requestAccounts reconnects must not silently downgrade One-Shot to Sticky).
    const created = await vault.getOrCreateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 42161, 'oneshot');
    const reconnected = await vault.getOrCreateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453, 'sticky');
    expect(reconnected.address).toBe(created.address);
    expect(reconnected.chainId).toBe(42161);
    expect(reconnected.mode).toBe('oneshot');
  });

  it('isolates Transit Ring per account (HD and non-HD) and rejects unknown accounts', async () => {
    const vault = await createSeededVault();

    // Unknown account is rejected.
    await expect(vault.getShieldTransitRingStatus('0xunknown', false)).rejects.toThrow(PublicError);
    await expect(vault.ensureShieldTransitRing('0xunknown', false)).rejects.toThrow(PublicError);

    // Add second HD account and two imported (non-HD) accounts and verify disjoint HD indices and distinct transit IDs.
    const acc2 = '0xshieldacct0002';
    const imported1 = '0xshieldimported0001';
    const imported2 = '0xshieldimported0002';
    const vaultKey = await Passworder.importVaultKey(
      await Passworder.decryptVaultKeyWithPassword(memoryStore['vault_key_password'] as any, TEST_PASSWORD)
    );
    const evm2 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as Address;
    await encryptAndSaveMany(
      [
        [
          'vault_accounts',
          [
            {
              type: WalletType.OnChain,
              name: 'Account 1',
              publicKey: TEST_ACC_PUB,
              isPublic: true,
              hdIndex: 0,
              authScheme: 'ecdsa',
              evmAddress: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address,
              relayEvmAddress: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address
            },
            {
              type: WalletType.OnChain,
              name: 'Account 2',
              publicKey: acc2,
              isPublic: true,
              hdIndex: 1,
              authScheme: 'ecdsa',
              evmAddress: evm2,
              relayEvmAddress: evm2
            },
            {
              type: WalletType.OnChain,
              name: 'Imported 1',
              publicKey: imported1,
              isPublic: true,
              hdIndex: -1,
              authScheme: 'ecdsa'
            },
            {
              type: WalletType.OnChain,
              name: 'Imported 2',
              publicKey: imported2,
              isPublic: true,
              hdIndex: -1,
              authScheme: 'ecdsa'
            }
          ]
        ]
      ],
      vaultKey
    );

    const ring1 = await vault.ensureShieldTransitRing(TEST_ACC_PUB, false);
    const ring2 = await vault.ensureShieldTransitRing(acc2, false);
    const ringImp1 = await vault.ensureShieldTransitRing(imported1, false);
    const ringImp2 = await vault.ensureShieldTransitRing(imported2, false);
    expect(ring1.accounts.map(a => a.hdIndex)).toEqual([10_000, 10_001, 10_002, 10_003]);
    expect(ring2.accounts.map(a => a.hdIndex)).toEqual([10_004, 10_005, 10_006, 10_007]);
    for (const r of [ringImp1, ringImp2]) {
      expect(r.accounts).toHaveLength(4);
      expect(r.accounts.every(a => a.hdIndex >= 0x4000_0000 && a.hdIndex < 0x8000_0000)).toBe(true);
    }
    const allHdIndices = [ring1, ring2, ringImp1, ringImp2].flatMap(r => r.accounts.map(a => a.hdIndex));
    const allAccountIds = [ring1, ring2, ringImp1, ringImp2].flatMap(r => r.accounts.map(a => a.accountId));
    expect(new Set(allHdIndices).size).toBe(16);
    expect(new Set(allAccountIds).size).toBe(16);
  });

  it('persists partial Transit Ring slots on failure and resumes from the first missing slot', async () => {
    const partialVault = await createSeededVault();

    // Fail at transitIndex === 1 -> saves slot 0.
    mockImportPublic
      .mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ACCOUNT_NOT_FOUND_ON_CHAIN' }))
      .mockRejectedValueOnce(new Error('ETIMEDOUT on slot 1'));
    await expect(partialVault.ensureShieldTransitRing(TEST_ACC_PUB, false)).rejects.toThrow();
    expect(mockCreateMidenWallet).toHaveBeenCalledTimes(1);
    const afterSlot1Fail = await partialVault.getShieldTransitRingStatus(TEST_ACC_PUB, false);
    expect(afterSlot1Fail.accounts.map(a => a.transitIndex)).toEqual([0]);

    // Resume from slot 1 and fail at transitIndex === 2 -> saves slots 0 and 1.
    mockCreateMidenWallet.mockClear();
    mockImportPublic
      .mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ACCOUNT_NOT_FOUND_ON_CHAIN' }))
      .mockRejectedValueOnce(new Error('ETIMEDOUT on slot 2'));
    await expect(partialVault.ensureShieldTransitRing(TEST_ACC_PUB, false)).rejects.toThrow();
    expect(mockCreateMidenWallet).toHaveBeenCalledTimes(1);
    const afterSlot2Fail = await partialVault.getShieldTransitRingStatus(TEST_ACC_PUB, false);
    expect(afterSlot2Fail.accounts.map(a => a.transitIndex)).toEqual([0, 1]);

    // Resume from slot 2 -> creates only slots 2 and 3.
    mockCreateMidenWallet.mockClear();
    const resumed = await partialVault.ensureShieldTransitRing(TEST_ACC_PUB, false);
    expect(resumed.accounts.map(a => a.transitIndex)).toEqual([0, 1, 2, 3]);
    expect(mockCreateMidenWallet).toHaveBeenCalledTimes(2);
  });

  it('aborts Transit Ring creation without saving if WASM hold is evicted inside importPublic or createMidenWallet', async () => {
    const evictedVault = await createSeededVault();

    // Evict inside mockImportPublic on slot 0.
    mockImportPublic.mockImplementationOnce(async () => {
      activeWasmHold = null;
      return '0xevicted';
    });
    await expect(evictedVault.ensureShieldTransitRing(TEST_ACC_PUB, false)).rejects.toThrow();
    expect(mockImportPublic).toHaveBeenCalledTimes(1);
    expect((await evictedVault.getShieldTransitRingStatus(TEST_ACC_PUB, false)).accounts).toEqual([]);

    // Slot 0 succeeds, then evict inside mockCreateMidenWallet on slot 1 -> does not advance to slot 2 or save slot 0.
    mockImportPublic.mockClear();
    mockCreateMidenWallet.mockClear();
    mockCreateMidenWallet
      .mockImplementationOnce(async (_walletType: unknown, seed: Uint8Array) => {
        return `0xtransit_${Buffer.from(seed.slice(0, 4)).toString('hex')}`;
      })
      .mockImplementationOnce(async () => {
        activeWasmHold = null;
        return '0xevicted_create';
      });
    await expect(evictedVault.ensureShieldTransitRing(TEST_ACC_PUB, false)).rejects.toThrow();
    expect(mockCreateMidenWallet).toHaveBeenCalledTimes(2);
    expect((await evictedVault.getShieldTransitRingStatus(TEST_ACC_PUB, false)).accounts).toEqual([]);
  });

  it('serializes resolveActiveShieldSiteKey behind concurrent burner rotation and retirement', async () => {
    const vault = await createSeededVault();
    await vault.getOrCreateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453);

    const rotatePromise = vault.rotateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453);
    const signAfterRotatePromise = vault.signShieldPersonalMessage(
      TEST_ACC_PUB,
      'https://app.uniswap.org',
      'hello after rotate'
    );
    const [rotated, signedAfterRotate] = await Promise.all([rotatePromise, signAfterRotatePromise]);
    expect(rotated.epoch).toBe(1);
    expect(signedAfterRotate.address).toBe(rotated.address);

    const retirePromise = vault.retireShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org');
    const signPromise = vault.signShieldPersonalMessage(TEST_ACC_PUB, 'https://app.uniswap.org', 'hello after retire');
    await retirePromise;
    await expect(signPromise).rejects.toThrow(/No active Shield burner/);
  });

  it('rejects updateShieldBurner when expectedEpoch/expectedAddress mismatches or burner is retired', async () => {
    const vault = await createSeededVault();
    const epoch0 = await vault.getOrCreateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453);
    const epoch1 = await vault.rotateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453);

    await expect(
      vault.updateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', {
        dirtyApprovals: true,
        expectedEpoch: epoch0.epoch
      })
    ).rejects.toThrow(PublicError);

    await expect(
      vault.updateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', {
        dirtyApprovals: true,
        expectedAddress: epoch0.address
      })
    ).rejects.toThrow(PublicError);

    expect(
      (
        await vault.updateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', {
          dirtyApprovals: true,
          expectedEpoch: epoch1.epoch,
          expectedAddress: epoch1.address
        })
      ).dirtyApprovals
    ).toBe(true);

    await vault.retireShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org');
    await expect(
      vault.updateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', { dirtyApprovals: true })
    ).rejects.toThrow(PublicError);
  });

  it('signs 0x-prefixed hex personal_sign payloads and falls back cleanly on odd-length or non-hex inputs', async () => {
    const vault = await createSeededVault();
    const burner = await vault.getOrCreateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453);

    const hexPayload = '0x68656c6c6f20736869656c64' as Hex; // "hello shield"
    const hexSigned = await vault.signShieldPersonalMessage(TEST_ACC_PUB, 'https://app.uniswap.org', hexPayload);
    expect(hexSigned.address).toBe(burner.address);
    await expect(recoverMessageAddress({ message: { raw: hexPayload }, signature: hexSigned.signature })).resolves.toBe(
      burner.address
    );
    await expect(recoverMessageAddress({ message: 'hello shield', signature: hexSigned.signature })).resolves.toBe(
      burner.address
    );

    const binaryHex = '0x0102FeFf' as Hex;
    const binarySigned = await vault.signShieldPersonalMessage(TEST_ACC_PUB, 'https://app.uniswap.org', binaryHex);
    await expect(
      recoverMessageAddress({ message: { raw: binaryHex }, signature: binarySigned.signature })
    ).resolves.toBe(burner.address);

    const emptyHexSigned = await vault.signShieldPersonalMessage(TEST_ACC_PUB, 'https://app.uniswap.org', '0x');
    await expect(recoverMessageAddress({ message: { raw: '0x' }, signature: emptyHexSigned.signature })).resolves.toBe(
      burner.address
    );

    const oddHexSigned = await vault.signShieldPersonalMessage(TEST_ACC_PUB, 'https://app.uniswap.org', '0x123');
    await expect(recoverMessageAddress({ message: '0x123', signature: oddHexSigned.signature })).resolves.toBe(
      burner.address
    );

    const nonHexSigned = await vault.signShieldPersonalMessage(TEST_ACC_PUB, 'https://app.uniswap.org', '0xzzzz');
    await expect(recoverMessageAddress({ message: '0xzzzz', signature: nonHexSigned.signature })).resolves.toBe(
      burner.address
    );
  });

  it('ignores expired pending shieldRelayJobs past deadline grace in removeSeedPhrase while blocking on active ones', async () => {
    const vault = await createSeededVault();
    const nowSec = Math.floor(Date.now() / 1000);

    pendingShieldJob = { status: 'pending', deadline: nowSec + 60 };
    await expect(vault.removeSeedPhrase()).rejects.toThrow(PublicError);

    pendingShieldJob = { status: 'pending', deadline: nowSec - RELAY_RESUME_GRACE_SECONDS - 10 };
    await expect(vault.removeSeedPhrase()).resolves.toBeUndefined();
    pendingShieldJob = undefined;
  });

  it('namespaces Transit Ring HD offsets and seeds by walletType across OnChain, OffChain, and Guardian at hdIndex 0', async () => {
    const vault = await createSeededVault();
    const accOffChain = '0xshield_offchain_0';
    const accGuardian = '0xshield_guardian_0';
    const vaultKey = await Passworder.importVaultKey(
      await Passworder.decryptVaultKeyWithPassword(memoryStore['vault_key_password'] as string, TEST_PASSWORD)
    );
    await encryptAndSaveMany(
      [
        [
          'vault_accounts',
          [
            {
              type: WalletType.OnChain,
              name: 'OnChain 0',
              publicKey: TEST_ACC_PUB,
              isPublic: true,
              hdIndex: 0,
              authScheme: 'ecdsa'
            },
            {
              type: WalletType.OffChain,
              name: 'OffChain 0',
              publicKey: accOffChain,
              isPublic: false,
              hdIndex: 0,
              authScheme: 'ecdsa'
            },
            {
              type: WalletType.Guardian,
              name: 'Guardian 0',
              publicKey: accGuardian,
              isPublic: false,
              hdIndex: 0,
              authScheme: 'ecdsa'
            }
          ]
        ]
      ],
      vaultKey
    );

    mockCreateMidenWallet.mockClear();
    const ringOnChain = await vault.ensureShieldTransitRing(TEST_ACC_PUB, false);
    const ringOffChain = await vault.ensureShieldTransitRing(accOffChain, false);
    const ringGuardian = await vault.ensureShieldTransitRing(accGuardian, false);

    expect(ringOnChain.accounts.map(a => a.hdIndex)).toEqual([10_000, 10_001, 10_002, 10_003]);
    expect(ringOffChain.accounts.every(a => a.hdIndex > 10_003 && a.hdIndex < 0x4000_0000)).toBe(true);
    expect(ringGuardian.accounts.every(a => a.hdIndex > 10_003 && a.hdIndex < 0x4000_0000)).toBe(true);

    const allHdIndices = [ringOnChain, ringOffChain, ringGuardian].flatMap(r => r.accounts.map(a => a.hdIndex));
    const allAccountIds = [ringOnChain, ringOffChain, ringGuardian].flatMap(r => r.accounts.map(a => a.accountId));
    expect(new Set(allHdIndices).size).toBe(12);
    expect(new Set(allAccountIds).size).toBe(12);
    expect(mockCreateMidenWallet.mock.calls.every(call => call[0] === WalletType.OnChain)).toBe(true);

    const testMnemonic =
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const expectedOffChainSeed = deriveClientSeed(testMnemonic, {
      keyDerivation: 'v1',
      walletType: WalletType.OffChain,
      authScheme: 'ecdsa',
      hdIndex: ringOffChain.accounts[0]!.hdIndex
    });
    const expectedGuardianSeed = deriveClientSeed(testMnemonic, {
      keyDerivation: 'v1',
      walletType: WalletType.Guardian,
      authScheme: 'ecdsa',
      hdIndex: ringGuardian.accounts[0]!.hdIndex
    });
    expect(ringOffChain.accounts[0]!.accountId).toBe(
      `0xtransit_${Buffer.from(expectedOffChainSeed.slice(0, 4)).toString('hex')}`
    );
    expect(ringGuardian.accounts[0]!.accountId).toBe(
      `0xtransit_${Buffer.from(expectedGuardianSeed.slice(0, 4)).toString('hex')}`
    );
  });

  it('rejects signShieldPersonalMessage and signShieldTypedData when expectedEpoch or expectedAddress mismatches after rotation', async () => {
    const vault = await createSeededVault();
    const epoch0 = await vault.getOrCreateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453);
    const permitTypedData = {
      domain: {
        name: 'Permit2',
        version: '1',
        chainId: 8453,
        verifyingContract: '0x000000000022d473030f116ddee9f6b43ac78ba3'
      },
      types: { PermitSingle: [{ name: 'spender', type: 'address' }] },
      primaryType: 'PermitSingle',
      message: { spender: ROUTER }
    };

    const okPersonal = await (
      vault.signShieldPersonalMessage as (
        pk: string,
        origin: string,
        message: string,
        expected?: { expectedEpoch?: number; expectedAddress?: Address }
      ) => Promise<{ address: Address; signature: Hex; erc1271Signature: Hex }>
    )(TEST_ACC_PUB, 'https://app.uniswap.org', 'hello', {
      expectedEpoch: epoch0.epoch,
      expectedAddress: epoch0.address
    });
    expect(okPersonal.address).toBe(epoch0.address);

    await expect(
      (
        vault.signShieldPersonalMessage as (
          pk: string,
          origin: string,
          message: string,
          expected?: { expectedEpoch?: number; expectedAddress?: Address }
        ) => Promise<unknown>
      )(TEST_ACC_PUB, 'https://app.uniswap.org', 'hello', { expectedEpoch: 99 })
    ).rejects.toThrow(PublicError);

    await expect(
      (
        vault.signShieldTypedData as (
          pk: string,
          origin: string,
          chainId: number,
          typedData: unknown,
          expected?: { expectedEpoch?: number; expectedAddress?: Address }
        ) => Promise<unknown>
      )(TEST_ACC_PUB, 'https://app.uniswap.org', 8453, permitTypedData, {
        expectedAddress: '0x000000000000000000000000000000000000dead'
      })
    ).rejects.toThrow(PublicError);

    const epoch1 = await vault.rotateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453);

    await expect(
      (
        vault.signShieldPersonalMessage as (
          pk: string,
          origin: string,
          message: string,
          expected?: { expectedEpoch?: number; expectedAddress?: Address }
        ) => Promise<unknown>
      )(TEST_ACC_PUB, 'https://app.uniswap.org', 'hello', { expectedEpoch: epoch0.epoch })
    ).rejects.toThrow(PublicError);

    await expect(
      (
        vault.signShieldTypedData as (
          pk: string,
          origin: string,
          chainId: number,
          typedData: unknown,
          expected?: { expectedEpoch?: number; expectedAddress?: Address }
        ) => Promise<unknown>
      )(TEST_ACC_PUB, 'https://app.uniswap.org', 8453, permitTypedData, {
        expectedEpoch: epoch0.epoch,
        expectedAddress: epoch0.address
      })
    ).rejects.toThrow(PublicError);

    const okTyped = await (
      vault.signShieldTypedData as (
        pk: string,
        origin: string,
        chainId: number,
        typedData: unknown,
        expected?: { expectedEpoch?: number; expectedAddress?: Address }
      ) => Promise<{ address: Address; signature: Hex; erc1271Signature: Hex }>
    )(TEST_ACC_PUB, 'https://app.uniswap.org', 8453, permitTypedData, {
      expectedEpoch: epoch1.epoch,
      expectedAddress: epoch1.address
    });
    expect(okTyped.address).toBe(epoch1.address);
  });

  it('rejects signShieldEvmOp when expectedEpoch or expectedAddress mismatches before or after rotation', async () => {
    const vault = await createSeededVault();
    const epoch0 = await vault.getOrCreateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453);
    const now = Math.floor(Date.now() / 1000);
    const salt = `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex;
    const authOp = { op: 'authorization' as const, chainId: 8453, nonce: 0 };
    const batchOp = {
      op: 'batch' as const,
      chainId: 8453,
      calls: [
        {
          to: USDC_BASE,
          value: '0',
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROUTER, 500n] })
        }
      ],
      batchNonce: batchNonceOf(0n, STANDARD_NONCE_KEY).toString(),
      salt,
      deadline: now + 600
    };

    const signWithExpected = (
      request: typeof authOp | typeof batchOp,
      expected: { expectedEpoch?: number; expectedAddress?: Address }
    ) => vault.signShieldEvmOp(TEST_ACC_PUB, 'https://app.uniswap.org', BASE_RELAY, request, expected);

    const okAuth = await signWithExpected(authOp, { expectedEpoch: epoch0.epoch, expectedAddress: epoch0.address });
    expect(okAuth.op).toBe('authorization');
    const okBatch = await signWithExpected(batchOp, { expectedEpoch: epoch0.epoch, expectedAddress: epoch0.address });
    expect(okBatch.op).toBe('batch');

    await expect(signWithExpected(authOp, { expectedEpoch: 99 })).rejects.toThrow(PublicError);
    await expect(
      signWithExpected(batchOp, { expectedAddress: '0x000000000000000000000000000000000000dead' })
    ).rejects.toThrow(PublicError);

    const epoch1 = await vault.rotateShieldBurner(TEST_ACC_PUB, 'https://app.uniswap.org', 8453);

    await expect(
      signWithExpected(authOp, { expectedEpoch: epoch0.epoch, expectedAddress: epoch0.address })
    ).rejects.toThrow(PublicError);
    await expect(
      signWithExpected(batchOp, { expectedEpoch: epoch0.epoch, expectedAddress: epoch0.address })
    ).rejects.toThrow(PublicError);

    const okRotatedAuth = await signWithExpected(authOp, {
      expectedEpoch: epoch1.epoch,
      expectedAddress: epoch1.address
    });
    expect(okRotatedAuth.op).toBe('authorization');
    const okRotatedBatch = await signWithExpected(batchOp, {
      expectedEpoch: epoch1.epoch,
      expectedAddress: epoch1.address
    });
    expect(okRotatedBatch.op).toBe('batch');
  });
});
