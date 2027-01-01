/**
 * @jest-environment node
 */
import { encodeFunctionData, erc20Abi, recoverAddress, type Address, type Hex } from 'viem';
import { recoverAuthorizationAddress } from 'viem/utils';

import { batchNonceOf } from 'lib/evm-relay/batch';
import type { BorrowChainContext } from 'lib/miden/borrow-key/context';
import { deriveBorrowLoanKey, MAX_BORROW_LOAN_INDEX } from 'lib/miden/borrow-key/derive';
import * as Passworder from 'lib/miden/passworder';
import type { RelaySignRequest } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import { encryptAndSaveMany, savePlain } from './safe-storage';
import { Vault } from './vault';

const memoryStore: Record<string, unknown> = {};
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: jest.fn(() => ({
    get: async (keys: string[]) => Object.fromEntries(keys.filter(k => k in memoryStore).map(k => [k, memoryStore[k]])),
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
  getMidenClient: jest.fn(),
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

const ROOT_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const OTHER_ROOT_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ACCOUNT = '0x0123456789abcdef0123456789abcd';
const OTHER_ACCOUNT = '0x0123456789abcdef0123456789abce';
const WATCH_ONLY = '0x0123456789abcdef0123456789abcf';
const EVM_ADDRESS: Address = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const OTHER_EVM_ADDRESS: Address = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const CALIBUR: Address = '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00';
const POOL: Address = '0xa238dd80c259a72e81d7e4664a9801593f98d1c5';
const USDC: Address = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const STRANGER: Address = '0x9999999999999999999999999999999999999999';

const CONTEXT: BorrowChainContext = {
  chain: {
    key: 'base',
    chainId: 8453,
    executor: '0x4444444444444444444444444444444444444444',
    calibur: {
      address: CALIBUR,
      runtimeHash: '0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4',
      domainName: 'Calibur',
      domainVersion: '1.0.0'
    },
    maxFeeMicroUsd: 50_000
  },
  markets: [
    {
      id: 'aave-base-eth',
      name: 'Aave V3',
      protocol: 'aave-v3',
      chainId: 8453,
      pool: POOL,
      collateral: { symbol: 'ETH', contractAddress: '0x4200000000000000000000000000000000000006' },
      loan: { symbol: 'USDC', contractAddress: USDC },
      swapRouter: '0x2626664c2603336e57b271c5c0b26f421741e481',
      borrowEnabled: false
    }
  ],
  circle: null,
  epoch: null
};

async function createVault(): Promise<Vault> {
  for (const k of Object.keys(memoryStore)) delete memoryStore[k];
  const vaultKey = await Passworder.importVaultKey(Passworder.generateVaultKey());
  const account = { type: WalletType.OnChain, isPublic: true, authScheme: 'ecdsa' };
  await encryptAndSaveMany(
    [
      [
        'vault_accounts',
        [
          { ...account, name: 'One', publicKey: ACCOUNT, hdIndex: 0, evmAddress: EVM_ADDRESS },
          { ...account, name: 'Two', publicKey: OTHER_ACCOUNT, hdIndex: 1, evmAddress: OTHER_EVM_ADDRESS },
          { ...account, name: 'Watch', publicKey: WATCH_ONLY, hdIndex: -1 }
        ]
      ],
      [`vault_accevmsecretkey_${EVM_ADDRESS}`, ROOT_KEY],
      [`vault_accevmsecretkey_${OTHER_EVM_ADDRESS}`, OTHER_ROOT_KEY]
    ],
    vaultKey
  );
  await savePlain('vault_ownmnemonic', false);
  return Reflect.construct(Vault, [vaultKey]);
}

const batchOf = (spender: Address): RelaySignRequest => ({
  op: 'batch',
  chainId: 8453,
  calls: [
    {
      to: USDC,
      value: '0',
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, 500n] })
    }
  ],
  batchNonce: batchNonceOf(0n).toString(),
  salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}`,
  deadline: Math.floor(Date.now() / 1000) + 600
});

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('the loan keys of the vault', () => {
  it('derives the address of each loan from the own key of the account', async () => {
    const vault = await createVault();
    const first = await vault.getBorrowLoanAddress(ACCOUNT, 0);
    expect(first).toBe(deriveBorrowLoanKey(ROOT_KEY, 0).address);
    expect(await vault.getBorrowLoanAddress(ACCOUNT, 1)).toBe(deriveBorrowLoanKey(ROOT_KEY, 1).address);
    expect(await vault.getBorrowLoanAddress(OTHER_ACCOUNT, 0)).toBe(deriveBorrowLoanKey(OTHER_ROOT_KEY, 0).address);
    expect(await vault.getBorrowLoanAddress(OTHER_ACCOUNT, 0)).not.toBe(first);
  });

  it('signs an allowed batch and the authorization with the key of that loan only', async () => {
    const vault = await createVault();
    const { address } = deriveBorrowLoanKey(ROOT_KEY, 3);
    const batch = await vault.signBorrowLoan(ACCOUNT, 3, CONTEXT, batchOf(POOL));
    if (batch.op !== 'batch') throw new Error('not a batch');
    expect(await recoverAddress({ hash: batch.digest, signature: batch.signature })).toBe(address);

    const signed = await vault.signBorrowLoan(ACCOUNT, 3, CONTEXT, { op: 'authorization', chainId: 8453, nonce: 2 });
    if (signed.op !== 'authorization') throw new Error('not an authorization');
    expect(signed.authorization).toMatchObject({ address: CALIBUR, chainId: 8453, nonce: 2 });
    expect(await recoverAuthorizationAddress({ authorization: signed.authorization })).toBe(address);
  });

  it('gives the reason of a refused batch', async () => {
    const vault = await createVault();
    await expect(vault.signBorrowLoan(ACCOUNT, 0, CONTEXT, batchOf(STRANGER))).rejects.toThrow(
      'Borrow signature refused: spender'
    );
    await expect(vault.signBorrowLoan(ACCOUNT, 0, { ...CONTEXT, markets: [] }, batchOf(POOL))).rejects.toThrow(
      'Borrow signature refused: market'
    );
  });

  it('refuses a watch-only account and an unknown account', async () => {
    const vault = await createVault();
    for (const account of [WATCH_ONLY, '0x00']) {
      await expect(vault.getBorrowLoanAddress(account, 0)).rejects.toThrow();
      await expect(vault.signBorrowLoan(account, 0, CONTEXT, batchOf(POOL))).rejects.toThrow();
    }
  });

  it.each([-1, 0.5, Number.NaN, MAX_BORROW_LOAN_INDEX + 1])('refuses the loan index %p', async index => {
    const vault = await createVault();
    await expect(vault.getBorrowLoanAddress(ACCOUNT, index)).rejects.toThrow('Failed to read the Borrow loan address');
    await expect(vault.signBorrowLoan(ACCOUNT, index, CONTEXT, batchOf(POOL))).rejects.toThrow(
      'Failed to sign for the Borrow loan'
    );
  });
});
