import { encodeFunctionData, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { encodeAbiParameters } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { batchNonceOf } from 'lib/evm-relay/batch';
import * as Passworder from 'lib/miden/passworder';
import { derivePerpsBurnerKey } from 'lib/miden/perps-key/derive';
import {
  HYPERLIQUID_L1_DOMAIN,
  HYPERLIQUID_L1_TYPES,
  hashPerpsL1Action,
  hashPerpsUserAction,
  type HyperliquidUserActionPayload
} from 'lib/miden/perps-key/hyperliquid-digest';
import * as Repo from 'lib/miden/repo';
import type { PerpsCctpFundingConfig, RelayConfig } from 'lib/remote-config/schema';
import { encodeHookFrame } from 'lib/usdcx/executor';
import { ERC20_APPROVE_ABI, TOKEN_MESSENGER_WITH_FEES_ABI } from 'lib/usdcx/protocol';
import { WalletType } from 'screens/onboarding/types';

import { getAccountsWriteQueue } from './accounts-write-queue';
import { PublicError } from './defaults';
import { encryptAndSaveMany, isStored, removeMany, savePlain } from './safe-storage';
import { Vault } from './vault';

const memoryStore: Record<string, unknown> = {};
let storageSetHook: ((items: Record<string, unknown>) => Promise<void> | void) | null = null;
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: jest.fn(() => ({
    get: async (keys: string[]) => {
      const out: Record<string, unknown> = {};
      for (const k of keys) if (k in memoryStore) out[k] = memoryStore[k];
      return out;
    },
    set: async (items: Record<string, unknown>) => {
      if (storageSetHook) await storageSetHook(items);
      Object.assign(memoryStore, items);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) delete memoryStore[k];
    }
  })),
  StorageProvider: class {}
}));

const mockGetMidenClient = jest.fn(async () => {
  throw new Error('WASM client must NEVER be initialized on Perps hot paths');
});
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
  withWasmClientLock: async <T>(fn: () => Promise<T>) => {
    const hold = {};
    activeWasmHold = hold;
    try {
      return await fn();
    } finally {
      if (activeWasmHold === hold) activeWasmHold = null;
    }
  },
  runWhenClientIdle: () => {}
}));
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));

const mockVerifyProtector = jest.fn(async () => {});
jest.mock('lib/miden/repo', () => {
  const rows: Array<Record<string, unknown>> = [];
  return {
    __perpsRows: rows,
    transactions: {
      where: () => ({ anyOf: () => ({ filter: () => ({ limit: () => ({ toArray: async () => [] }) }) }) }),
      filter: () => ({ toArray: async () => [] })
    },
    perpsTransfers: {
      filter: (fn: (r: Record<string, unknown>) => boolean) => ({
        first: async () => rows.find(fn)
      }),
      clear: async () => {
        rows.length = 0;
      }
    },
    predictionsTransfers: {
      filter: () => ({ first: async () => undefined }),
      clear: async () => {}
    }
  };
});

const TEST_ROOT_EVM_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TEST_ACC_PUB = '0xaccpubkey0001';
const TEST_PASSWORD = 'correct-horse-battery';

const CALIBUR: Address = '0x6666666666666666666666666666666666666666';
const EXECUTOR: Address = '0x4444444444444444444444444444444444444444';
const FEE_RECIPIENT: Address = '0x5555555555555555555555555555555555555555';
const USDC: Address = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const MESSENGER: Address = '0x2222222222222222222222222222222222222222';
const FORWARDER: Address = '0x3333333333333333333333333333333333333333';

const RELAY: RelayConfig = {
  baseUrl: 'https://relay.example',
  executor: EXECUTOR,
  feeRecipient: FEE_RECIPIENT,
  calibur: {
    address: CALIBUR,
    runtimeHash: `0x${'cc'.repeat(32)}`,
    domainName: 'Calibur',
    domainVersion: '1'
  },
  maxFee: { l1: 5_000_000, l2: 500_000 }
};

const CCTP: PerpsCctpFundingConfig = {
  chainId: 42161,
  usdc: USDC,
  tokenMessengerWithFees: MESSENGER,
  cctpForwarder: FORWARDER,
  bridge2: '0x9999999999999999999999999999999999999999',
  hyperEvmDomain: 19,
  relay: RELAY
};

async function createSeededVault(): Promise<Vault> {
  storageSetHook = null;
  for (const key of Object.keys(memoryStore)) delete memoryStore[key];
  const vaultKeyBytes = Passworder.generateVaultKey();
  const vaultKey = await Passworder.importVaultKey(vaultKeyBytes);
  const encryptedVaultKey = await Passworder.encryptVaultKeyWithPassword(vaultKeyBytes, TEST_PASSWORD);
  await savePlain('vault_key_password', encryptedVaultKey);
  const evmAddr = privateKeyToAccount(TEST_ROOT_EVM_KEY).address.toLowerCase();
  const mnemonic = 'test test test test test test test test test test test junk';
  await encryptAndSaveMany(
    [
      ['vault_check', mnemonic],
      ['vault_mnemonic', mnemonic],
      [
        'vault_accounts',
        [{ publicKey: TEST_ACC_PUB, evmAddress: evmAddr, hdIndex: 0, name: 'Main', type: 0, isPublic: false }]
      ],
      [`vault_accevmsecretkey_${evmAddr}`, TEST_ROOT_EVM_KEY]
    ],
    vaultKey
  );
  await savePlain('vault_curraccpubkey', TEST_ACC_PUB);
  await savePlain('vault_ownmnemonic', false);
  return new (Vault as unknown as new (key: CryptoKey) => Vault)(vaultKey);
}

describe('Vault Perps key management and structured signing', () => {
  let spyVerifyProtector: jest.SpyInstance;

  beforeEach(() => {
    mockGetMidenClient.mockClear();
    mockVerifyProtector.mockClear();
    (Repo as unknown as { __perpsRows: unknown[] }).__perpsRows.length = 0;
    spyVerifyProtector = jest.spyOn(Vault, 'verifyProtector').mockImplementation(mockVerifyProtector);
  });

  afterEach(() => {
    spyVerifyProtector.mockRestore();
  });

  it('lazily seeds burner 0, creates sequential burners without exposing private keys, and supports rename + restore', async () => {
    const vault = await createSeededVault();
    const initial = await vault.listPerpsBurners(TEST_ACC_PUB);
    expect(initial).toHaveLength(1);
    expect(initial[0]!.index).toBe(0);
    expect(initial[0]!.address).toBe(derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 0).address);
    expect(JSON.stringify(initial)).not.toContain(derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 0).privateKey.slice(2));

    const b1 = await vault.createPerpsBurner(TEST_ACC_PUB, 'Swing');
    expect(b1.index).toBe(1);
    expect(b1.alias).toBe('Swing');
    expect(b1.address).toBe(derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 1).address);

    await vault.renamePerpsBurner(TEST_ACC_PUB, 1, 'Hedging');
    await vault.restorePerpsBurners(TEST_ACC_PUB, [{ index: 0, activatedOnHyperCore: true }, { index: 3 }]);
    const listed = await vault.listPerpsBurners(TEST_ACC_PUB);
    expect(listed.map(b => [b.index, b.alias, b.activatedOnHyperCore])).toEqual([
      [0, expect.any(String), true],
      [1, 'Hedging', undefined],
      [3, expect.any(String), undefined]
    ]);
    expect(mockGetMidenClient).not.toHaveBeenCalled();
  });

  it('generates and persists ephemeral agent keys inside Vault and signs L1 actions with monotonic nonces and Close-Only enforcement', async () => {
    const vault = await createSeededVault();
    const ensured = await vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet');
    expect(ensured.agentAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(ensured.alreadyApproved).toBe(false);
    expect(JSON.stringify(ensured)).not.toContain(derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 0).privateKey.slice(2));

    // Verify approveAgent EIP-712 signature recovers to burner 0 address
    expect(ensured.approveAgentAction).toBeDefined();
    expect(ensured.signature).toBeDefined();
    const { typedData } = hashPerpsUserAction('mainnet', ensured.approveAgentAction!);
    const sigHex =
      `${ensured.signature!.r}${ensured.signature!.s.slice(2)}${ensured.signature!.v === 27 ? '1b' : '1c'}` as Hex;
    const approveSigner = await recoverTypedDataAddress({ ...typedData, signature: sigHex });
    expect(approveSigner.toLowerCase()).toBe(derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 0).address.toLowerCase());

    await vault.markPerpsAgentApproved(TEST_ACC_PUB, 0, 'mainnet', ensured.agentAddress);

    // Sign L1 order -> Close-Only blocks open order, permits reduceOnly close, enforces strictly monotonic nonce
    const openAction = {
      type: 'order',
      orders: [{ a: 0, b: true, p: '100000', s: '0.01', r: false, t: { limit: { tif: 'Gtc' } } }],
      grouping: 'na'
    };
    await expect(vault.signPerpsL1Action(TEST_ACC_PUB, 0, 'mainnet', openAction, { closeOnly: true })).rejects.toThrow(
      PublicError
    );

    const closeAction = {
      type: 'order',
      orders: [{ a: 0, b: false, p: '100000', s: '0.01', r: true, t: { limit: { tif: 'Ioc' } } }],
      grouping: 'na'
    };
    const r1 = await vault.signPerpsL1Action(TEST_ACC_PUB, 0, 'mainnet', closeAction, { closeOnly: true });
    const r2 = await vault.signPerpsL1Action(TEST_ACC_PUB, 0, 'mainnet', closeAction, { closeOnly: true });
    expect(r2.nonce).toBeGreaterThan(r1.nonce);

    const l1Typed = hashPerpsL1Action('mainnet', closeAction, r1.nonce).typedData;
    const l1Recovered = await recoverTypedDataAddress({
      domain: HYPERLIQUID_L1_DOMAIN,
      types: HYPERLIQUID_L1_TYPES,
      primaryType: 'Agent',
      message: l1Typed.message,
      signature: r1.rawHex
    });
    expect(l1Recovered.toLowerCase()).toBe(ensured.agentAddress.toLowerCase());
    expect(mockGetMidenClient).not.toHaveBeenCalled();
  });

  it('requires Vault.verifyProtector on withdraw3 and spotSend and rejects caller-supplied approveAgent', async () => {
    const vault = await createSeededVault();
    await expect(
      vault.signPerpsUserAction(
        TEST_ACC_PUB,
        0,
        'mainnet',
        { type: 'approveAgent', agentAddress: FORWARDER, agentName: 'x', nonce: 1 },
        { closeOnly: false, maxBuilderFeeBps: 0 }
      )
    ).rejects.toThrow(PublicError);

    const signed = await vault.signPerpsUserAction(
      TEST_ACC_PUB,
      0,
      'mainnet',
      {
        type: 'withdraw3',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        destination: FORWARDER,
        amount: '25',
        time: Date.now()
      },
      { closeOnly: true, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
    );
    expect(signed.burnerAddress).toBe(derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 0).address);
    expect(mockVerifyProtector).toHaveBeenCalledWith(TEST_PASSWORD, 'perps-withdraw');

    await vault.signPerpsUserAction(
      TEST_ACC_PUB,
      0,
      'mainnet',
      {
        type: 'spotSend',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        destination: FORWARDER,
        token: 'USDC:0x6d1e7cde53ba9467b783cb7c530ce054',
        amount: '15',
        time: Date.now()
      },
      { closeOnly: true, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
    );
    expect(mockVerifyProtector).toHaveBeenCalledWith(TEST_PASSWORD, 'perps-spot-send');
  });

  it('derives burner first, binds default chain fields, and validates opts.authPurpose strictly before protector or nonce allocation', async () => {
    const vault = await createSeededVault();
    const burner0 = derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 0).address;
    const mainnetNonceKey = `vault_perpsnoncehwm_${TEST_ACC_PUB.toLowerCase()}:0:mainnet`;
    expect(await isStored(mainnetNonceKey)).toBe(false);

    // Out-of-bounds burner index fails during burner-first derivation before protector prompt.
    await expect(
      vault.signPerpsUserAction(
        TEST_ACC_PUB,
        1000,
        'mainnet',
        {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: FORWARDER,
          amount: '25',
          time: 1
        },
        { closeOnly: true, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
      )
    ).rejects.toThrow(PublicError);
    expect(mockVerifyProtector).not.toHaveBeenCalled();

    // Mismatched or extraneous opts.authPurpose rejects without touching verifyProtector or allocating nonce HWM.
    const badPurposeCases: Array<{
      action: HyperliquidUserActionPayload;
      authPurpose: Parameters<Vault['signPerpsUserAction']>[4]['authPurpose'];
    }> = [
      {
        action: {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: FORWARDER,
          amount: '25',
          time: 1
        },
        authPurpose: 'perps-spot-send'
      },
      {
        action: {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: FORWARDER,
          amount: '25',
          time: 1
        },
        authPurpose: 'predictions-withdraw'
      },
      {
        action: {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: FORWARDER,
          amount: '25',
          time: 1
        },
        authPurpose: 'unlock'
      },
      {
        action: {
          type: 'spotSend',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: FORWARDER,
          token: 'USDC:0x6d1e7cde53ba9467b783cb7c530ce054',
          amount: '15',
          time: 1
        },
        authPurpose: 'perps-withdraw'
      },
      {
        action: {
          type: 'usdClassTransfer',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          amount: '5',
          toPerp: true,
          nonce: 1
        },
        authPurpose: 'perps-withdraw'
      }
    ];

    for (const { action, authPurpose } of badPurposeCases) {
      await expect(
        vault.signPerpsUserAction(TEST_ACC_PUB, 0, 'mainnet', action, {
          closeOnly: false,
          maxBuilderFeeBps: 0,
          credential: TEST_PASSWORD,
          authPurpose
        })
      ).rejects.toThrow(PublicError);
    }
    expect(mockVerifyProtector).not.toHaveBeenCalled();
    expect(await isStored(mainnetNonceKey)).toBe(false);

    // Omitted hyperliquidChain and signatureChainId bind network defaults cleanly and matching authPurpose works.
    const withdrawSigned = await vault.signPerpsUserAction(
      TEST_ACC_PUB,
      0,
      'testnet',
      {
        type: 'withdraw3',
        destination: FORWARDER,
        amount: '25',
        time: 123
      } as HyperliquidUserActionPayload,
      { closeOnly: true, maxBuilderFeeBps: 0, credential: TEST_PASSWORD, authPurpose: 'perps-withdraw' }
    );
    expect(mockVerifyProtector).toHaveBeenCalledTimes(1);
    expect(mockVerifyProtector).toHaveBeenLastCalledWith(TEST_PASSWORD, 'perps-withdraw');
    expect(withdrawSigned.action.hyperliquidChain).toBe('Testnet');
    expect(withdrawSigned.action.signatureChainId).toBe('0x66eee');
    if (withdrawSigned.action.type !== 'withdraw3') throw new Error('Expected withdraw3');
    expect(withdrawSigned.action.time).toBe(withdrawSigned.nonce);
    const wTyped = hashPerpsUserAction('testnet', withdrawSigned.action).typedData;
    const wRecovered = await recoverTypedDataAddress({ ...wTyped, signature: withdrawSigned.rawHex });
    expect(wRecovered.toLowerCase()).toBe(burner0.toLowerCase());

    const transferSigned = await vault.signPerpsUserAction(
      TEST_ACC_PUB,
      0,
      'mainnet',
      {
        type: 'usdClassTransfer',
        amount: '5',
        toPerp: true,
        nonce: 9
      } as HyperliquidUserActionPayload,
      { closeOnly: false, maxBuilderFeeBps: 0 }
    );
    expect(transferSigned.action.hyperliquidChain).toBe('Mainnet');
    expect(transferSigned.action.signatureChainId).toBe('0x66eee');
    if (transferSigned.action.type !== 'usdClassTransfer') throw new Error('Expected usdClassTransfer');
    expect(transferSigned.action.nonce).toBe(transferSigned.nonce);
    const tTyped = hashPerpsUserAction('mainnet', transferSigned.action).typedData;
    const tRecovered = await recoverTypedDataAddress({ ...tTyped, signature: transferSigned.rawHex });
    expect(tRecovered.toLowerCase()).toBe(burner0.toLowerCase());
    expect(mockVerifyProtector).toHaveBeenCalledTimes(1);

    const spotSigned = await vault.signPerpsUserAction(
      TEST_ACC_PUB,
      0,
      'mainnet',
      {
        type: 'spotSend',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        destination: FORWARDER,
        token: 'USDC:0x6d1e7cde53ba9467b783cb7c530ce054',
        amount: '15',
        time: 1
      },
      { closeOnly: true, maxBuilderFeeBps: 0, credential: TEST_PASSWORD, authPurpose: 'perps-spot-send' }
    );
    expect(mockVerifyProtector).toHaveBeenCalledTimes(2);
    expect(mockVerifyProtector).toHaveBeenLastCalledWith(TEST_PASSWORD, 'perps-spot-send');
    expect(spotSigned.burnerAddress).toBe(burner0);

    const platformCredential = { credentialId: 'AQIDBA', prfSecret: 'B'.repeat(43) };
    const passkeySigned = await vault.signPerpsUserAction(
      TEST_ACC_PUB,
      0,
      'testnet',
      {
        type: 'withdraw3',
        destination: FORWARDER,
        amount: '25',
        time: 124
      } as HyperliquidUserActionPayload,
      { closeOnly: true, maxBuilderFeeBps: 0, platformCredential, authPurpose: 'perps-withdraw' }
    );
    expect(mockVerifyProtector).toHaveBeenCalledTimes(3);
    expect(mockVerifyProtector).toHaveBeenLastCalledWith(undefined, 'perps-withdraw', platformCredential);
    expect(passkeySigned.action.type).toBe('withdraw3');
  });

  it('signs validated Arbitrum Calibur CCTP batch under burner key', async () => {
    const vault = await createSeededVault();
    const burner = derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 0).address;
    const hook = encodeHookFrame('hypercore-deposit', encodeAbiParameters([{ type: 'address' }], [burner]));
    const batchReq = {
      op: 'batch' as const,
      chainId: CCTP.chainId,
      calls: [
        {
          to: USDC,
          value: '0',
          data: encodeFunctionData({ abi: ERC20_APPROVE_ABI, functionName: 'approve', args: [MESSENGER, 10_000_000n] })
        },
        {
          to: MESSENGER,
          value: '0',
          data: encodeFunctionData({
            abi: TOKEN_MESSENGER_WITH_FEES_ABI,
            functionName: 'depositForBurnWithHookAndFees',
            args: [
              9_500_000n,
              CCTP.hyperEvmDomain,
              `0x000000000000000000000000${FORWARDER.slice(2)}`,
              USDC,
              `0x000000000000000000000000${FORWARDER.slice(2)}`,
              hook,
              { signedQuote: '0x1234', refundAddress: burner }
            ]
          })
        }
      ],
      batchNonce: batchNonceOf(1n).toString(),
      salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
      deadline: Math.floor(Date.now() / 1000) + 600
    };
    const res = await vault.signPerpsBurnerEvmOp(TEST_ACC_PUB, 0, batchReq, {
      cctpConfig: CCTP,
      relayConfig: RELAY,
      closeOnly: false
    });
    expect(res).toMatchObject({
      op: 'batch',
      signature: expect.stringMatching(/^0x[0-9a-f]+$/)
    });
    await expect(
      vault.signPerpsBurnerEvmOp(TEST_ACC_PUB, 0, batchReq, {
        cctpConfig: CCTP,
        relayConfig: RELAY,
        closeOnly: true
      })
    ).rejects.toThrow(PublicError);
  });

  it('blocks removeSeedPhrase when an active non-restored perpsTransfer exists', async () => {
    const vault = await createSeededVault();
    const rows = (Repo as unknown as { __perpsRows: Array<Record<string, unknown>> }).__perpsRows;
    rows.push({
      id: 'active-perps',
      status: 'submitted',
      restoredFromBackup: false
    });
    await expect(vault.removeSeedPhrase()).rejects.toThrow(PublicError);
    rows[0]!.restoredFromBackup = true;
    // Now only a restored row exists — removeSeedPhrase should NOT reject for perpsTransfers busyness
    // (it stops at our mock WASM client stub later rather than throwing seedRemovalBusy).
    await expect(vault.removeSeedPhrase()).rejects.toThrow(/WASM|seedRemovalFailed/);
    expect(mockGetMidenClient).toHaveBeenCalled();
  });

  it('previews deterministic public burner addresses in bounds without mutating stored burners', async () => {
    const vault = await createSeededVault();
    const preview = await vault.previewPerpsBurnerAddresses(TEST_ACC_PUB, 2, 3);
    expect(preview).toEqual([
      { index: 2, address: derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 2).address },
      { index: 3, address: derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 3).address },
      { index: 4, address: derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 4).address }
    ]);
    const listed = await vault.listPerpsBurners(TEST_ACC_PUB);
    expect(listed.map(b => b.index)).toEqual([0]);
    await expect(vault.previewPerpsBurnerAddresses(TEST_ACC_PUB, -1, 5)).rejects.toThrow(PublicError);
    await expect(vault.previewPerpsBurnerAddresses(TEST_ACC_PUB, 0, 25)).rejects.toThrow(PublicError);
  });

  it('serializes concurrent burner metadata writes and agent key lifecycle operations per scope', async () => {
    const vault = await createSeededVault();
    const [b1, b2] = await Promise.all([
      vault.createPerpsBurner(TEST_ACC_PUB, 'Alpha'),
      vault.createPerpsBurner(TEST_ACC_PUB, 'Beta')
    ]);
    expect([b1.index, b2.index].sort((a, b) => a - b)).toEqual([1, 2]);
    const listedAfterCreate = await vault.listPerpsBurners(TEST_ACC_PUB);
    expect(listedAfterCreate.map(b => b.index)).toEqual([0, 1, 2]);

    await Promise.all([
      vault.renamePerpsBurner(TEST_ACC_PUB, 1, 'Desk A'),
      vault.restorePerpsBurners(TEST_ACC_PUB, [{ index: 2, activatedOnHyperCore: true }])
    ]);
    const listedAfterUpdates = await vault.listPerpsBurners(TEST_ACC_PUB);
    expect(listedAfterUpdates.find(b => b.index === 1)?.alias).toBe('Desk A');
    expect(listedAfterUpdates.find(b => b.index === 2)?.activatedOnHyperCore).toBe(true);

    const [agentA, agentB] = await Promise.all([
      vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet'),
      vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet')
    ]);
    expect(agentB.agentAddress).toBe(agentA.agentAddress);
    await expect(
      Promise.all([
        vault.markPerpsAgentApproved(TEST_ACC_PUB, 0, 'mainnet', agentA.agentAddress),
        vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet', { forceRotate: true })
      ])
    ).resolves.toBeDefined();
  });

  it('isolates per-scope queue errors and serializes initial listPerpsBurners seeding with createPerpsBurner', async () => {
    const vault = await createSeededVault();
    const [listed, created] = await Promise.all([
      vault.listPerpsBurners(TEST_ACC_PUB),
      vault.createPerpsBurner(TEST_ACC_PUB, 'Second')
    ]);
    expect(listed.map(b => b.index)).toEqual([0]);
    expect(created.index).toBe(1);

    const [created2, listedDuringCreate, renamedDuringCreate] = await Promise.all([
      vault.createPerpsBurner(TEST_ACC_PUB, 'Third'),
      vault.listPerpsBurners(TEST_ACC_PUB),
      vault.renamePerpsBurner(TEST_ACC_PUB, 2, 'Renamed Third')
    ]);
    expect(created2.index).toBe(2);
    expect(listedDuringCreate.map(b => b.index)).toEqual([0, 1, 2]);
    expect(renamedDuringCreate.find(b => b.index === 2)?.alias).toBe('Renamed Third');

    const [renameRes, createRes] = await Promise.allSettled([
      vault.renamePerpsBurner(TEST_ACC_PUB, 99, 'Missing'),
      vault.createPerpsBurner(TEST_ACC_PUB, 'Fourth')
    ]);
    expect(renameRes.status).toBe('rejected');
    expect(createRes).toMatchObject({ status: 'fulfilled', value: { index: 3 } });

    const ensured = await vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet');
    const [badApprove, goodApprove] = await Promise.allSettled([
      vault.markPerpsAgentApproved(TEST_ACC_PUB, 0, 'mainnet', FORWARDER),
      vault.markPerpsAgentApproved(TEST_ACC_PUB, 0, 'mainnet', ensured.agentAddress)
    ]);
    expect(badApprove.status).toBe('rejected');
    expect(goodApprove.status).toBe('fulfilled');
    const afterApprove = await vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet');
    expect(afterApprove.alreadyApproved).toBe(true);

    const rotatePromise = vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet', { forceRotate: true });
    const staleApprove = vault.markPerpsAgentApproved(TEST_ACC_PUB, 0, 'mainnet', ensured.agentAddress);
    const rotated = await rotatePromise;
    expect(rotated.agentAddress).not.toBe(ensured.agentAddress);
    await expect(staleApprove).rejects.toThrow(PublicError);
  });

  it('derives and backfills HD EVM keys for legacy accounts missing evmAddress, restores missing HD key blobs, and rejects mismatched or hdIndex -1 imported accounts', async () => {
    for (const key of Object.keys(memoryStore)) delete memoryStore[key];
    const vaultKeyBytes = Passworder.generateVaultKey();
    const vaultKey = await Passworder.importVaultKey(vaultKeyBytes);
    await savePlain('vault_key_password', await Passworder.encryptVaultKeyWithPassword(vaultKeyBytes, TEST_PASSWORD));
    const evmAddr = privateKeyToAccount(TEST_ROOT_EVM_KEY).address.toLowerCase();
    const mnemonic = 'test test test test test test test test test test test junk';
    const accLegacyHd = '0xlegacy_hd_0';
    const accMissingBlobHd = '0xmissing_blob_hd_0';
    const accMismatchHd = '0xmismatch_hd_1';
    const accImported = '0ximported_single';

    await encryptAndSaveMany(
      [
        ['vault_check', mnemonic],
        ['vault_mnemonic', mnemonic],
        [
          'vault_accounts',
          [
            { publicKey: accLegacyHd, hdIndex: 0, name: 'Legacy HD', type: WalletType.OnChain, isPublic: false },
            {
              publicKey: accMissingBlobHd,
              evmAddress: evmAddr,
              hdIndex: 0,
              name: 'Missing Blob HD',
              type: WalletType.OnChain,
              isPublic: false
            },
            {
              publicKey: accMismatchHd,
              evmAddress: '0x000000000000000000000000000000000000dead',
              hdIndex: 1,
              name: 'Mismatch HD',
              type: WalletType.OnChain,
              isPublic: false
            },
            { publicKey: accImported, hdIndex: -1, name: 'Imported Key', type: WalletType.OnChain, isPublic: false }
          ]
        ]
      ],
      vaultKey
    );
    await savePlain('vault_curraccpubkey', accLegacyHd);
    await savePlain('vault_ownmnemonic', true);
    const vault = new (Vault as unknown as new (key: CryptoKey) => Vault)(vaultKey);

    // 1. Legacy HD account missing evmAddress derives from stored mnemonic, backfills account metadata, and persists encrypted key.
    const listedLegacy = await vault.listPerpsBurners(accLegacyHd);
    expect(listedLegacy).toHaveLength(1);
    expect(listedLegacy[0]?.address).toBe(derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 0).address);

    const accountsAfterBackfill = await vault.fetchAccounts();
    const updatedLegacy = accountsAfterBackfill.find(a => a.publicKey === accLegacyHd);
    expect(updatedLegacy?.evmAddress?.toLowerCase()).toBe(evmAddr);
    expect(updatedLegacy?.relayEvmAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(await isStored(`vault_accevmsecretkey_${evmAddr}`)).toBe(true);

    // 2. HD account with matching evmAddress but missing secret key blob restores key blob without modifying evmAddress.
    await removeMany([`vault_accevmsecretkey_${evmAddr}`]);
    const listedMissingBlob = await vault.listPerpsBurners(accMissingBlobHd);
    expect(listedMissingBlob[0]?.address).toBe(derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 0).address);
    expect(await isStored(`vault_accevmsecretkey_${evmAddr}`)).toBe(true);

    // 3. HD account whose stored evmAddress does not match derived address is rejected cleanly.
    await expect(vault.listPerpsBurners(accMismatchHd)).rejects.toThrow('EVM key not found');

    // 4. Imported single-key account (hdIndex: -1) rejects with 'Account has no EVM key'.
    await expect(vault.listPerpsBurners(accImported)).rejects.toThrow('Account has no EVM key');
  });

  it('serializes HD EVM backfill on getAccountsWriteQueue without clobbering concurrent accountsStrgKey edits and queues accountsUpdated once', async () => {
    for (const key of Object.keys(memoryStore)) delete memoryStore[key];
    const vaultKeyBytes = Passworder.generateVaultKey();
    const vaultKey = await Passworder.importVaultKey(vaultKeyBytes);
    await savePlain('vault_key_password', await Passworder.encryptVaultKeyWithPassword(vaultKeyBytes, TEST_PASSWORD));
    const evmAddr = privateKeyToAccount(TEST_ROOT_EVM_KEY).address.toLowerCase();
    const mnemonic = 'test test test test test test test test test test test junk';
    const accLegacyHd = '0xlegacy_hd_queue_0';
    const accOther = '0ximported_queue_other';
    const accNew = '0xconcurrent_new';

    await encryptAndSaveMany(
      [
        ['vault_check', mnemonic],
        ['vault_mnemonic', mnemonic],
        [
          'vault_accounts',
          [
            { publicKey: accLegacyHd, hdIndex: 0, name: 'Legacy HD', type: WalletType.OnChain, isPublic: false },
            { publicKey: accOther, hdIndex: -1, name: 'Before Concurrent', type: WalletType.OnChain, isPublic: false }
          ]
        ]
      ],
      vaultKey
    );
    await savePlain('vault_curraccpubkey', accLegacyHd);
    await savePlain('vault_ownmnemonic', true);
    const vault = new (Vault as unknown as new (key: CryptoKey) => Vault)(vaultKey);

    let markParkedEntered!: () => void;
    const parkedEntered = new Promise<void>(resolve => {
      markParkedEntered = resolve;
    });
    let releaseParked!: () => void;
    const parkedReleaseGate = new Promise<void>(resolve => {
      releaseParked = resolve;
    });

    const concurrentWritePromise = getAccountsWriteQueue().add(async () => {
      const currentBeforePause = await vault.fetchAccounts();
      markParkedEntered();
      await parkedReleaseGate;
      const updatedConcurrent = [
        ...currentBeforePause.map(acc => (acc.publicKey === accOther ? { ...acc, name: 'Concurrent Rename' } : acc)),
        { publicKey: accNew, hdIndex: -1, name: 'Concurrent Added', type: WalletType.OnChain, isPublic: false }
      ];
      await encryptAndSaveMany([['vault_accounts', updatedConcurrent]], vaultKey);
    });

    await parkedEntered;
    const listPromise = vault.listPerpsBurners(accLegacyHd);
    await new Promise(resolve => setTimeout(resolve, 15));

    // Backfill must wait on getAccountsWriteQueue() before writing accountsStrgKey.
    const accountsBeforeRelease = await vault.fetchAccounts();
    expect(accountsBeforeRelease.find(a => a.publicKey === accLegacyHd)?.evmAddress).toBeUndefined();
    expect(
      (vault as unknown as { consumePerpsAccountsUpdate?: () => unknown }).consumePerpsAccountsUpdate?.()
    ).toBeNull();

    releaseParked();
    await Promise.all([concurrentWritePromise, listPromise]);

    const mergedAccounts = await vault.fetchAccounts();
    expect(mergedAccounts.find(a => a.publicKey === accOther)?.name).toBe('Concurrent Rename');
    expect(mergedAccounts.find(a => a.publicKey === accNew)?.name).toBe('Concurrent Added');
    const backfilledLegacy = mergedAccounts.find(a => a.publicKey === accLegacyHd);
    expect(backfilledLegacy?.evmAddress?.toLowerCase()).toBe(evmAddr);
    expect(backfilledLegacy?.relayEvmAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);

    const consume = (
      vault as unknown as {
        consumePerpsAccountsUpdate?: () => {
          accounts: Array<{ publicKey: string; evmAddress?: string; name?: string }>;
          currentAccount: { publicKey: string; evmAddress?: string };
        } | null;
      }
    ).consumePerpsAccountsUpdate;
    expect(typeof consume).toBe('function');
    const pendingUpdate = consume?.call(vault);
    expect(pendingUpdate?.currentAccount.publicKey).toBe(accLegacyHd);
    expect(pendingUpdate?.currentAccount.evmAddress?.toLowerCase()).toBe(evmAddr);
    expect(pendingUpdate?.accounts.find(a => a.publicKey === accNew)?.name).toBe('Concurrent Added');
    expect(consume?.call(vault)).toBeNull();

    // Subsequent call when already backfilled leaves consumePerpsAccountsUpdate() null.
    await vault.listPerpsBurners(accLegacyHd);
    expect(consume?.call(vault)).toBeNull();
  });

  it('rejects L1 signing for unapproved agents and serializes signPerpsL1Action behind perpsAgentQueues rotations', async () => {
    const vault = await createSeededVault();
    const closeAction = {
      type: 'order',
      orders: [{ a: 0, b: false, p: '100000', s: '0.01', r: true, t: { limit: { tif: 'Ioc' } } }],
      grouping: 'na'
    };

    const ensured1 = await vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet');
    // Unapproved agent key must be refused before markPerpsAgentApproved completes.
    await expect(vault.signPerpsL1Action(TEST_ACC_PUB, 0, 'mainnet', closeAction, { closeOnly: true })).rejects.toThrow(
      'AGENT_NOT_APPROVED'
    );

    await vault.markPerpsAgentApproved(TEST_ACC_PUB, 0, 'mainnet', ensured1.agentAddress);

    // Pause ensurePerpsAgent({ forceRotate: true }) right before persisting the new unapproved agent key.
    let markRotateEntered!: () => void;
    const rotateEntered = new Promise<void>(resolve => {
      markRotateEntered = resolve;
    });
    let releaseRotate!: () => void;
    const rotateGate = new Promise<void>(resolve => {
      releaseRotate = resolve;
    });
    try {
      storageSetHook = async () => {
        storageSetHook = null;
        markRotateEntered();
        await rotateGate;
      };

      const rotatePromise = vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet', { forceRotate: true });
      await rotateEntered;

      let l1Settled = false;
      const l1Result = vault.signPerpsL1Action(TEST_ACC_PUB, 0, 'mainnet', closeAction, { closeOnly: true }).then(
        val => {
          l1Settled = true;
          return { ok: true as const, val };
        },
        err => {
          l1Settled = true;
          return { ok: false as const, err };
        }
      );

      // Wait long enough for un-queued WebCrypto read+decrypt+sign to finish if not serialized behind perpsAgentQueues.
      await new Promise(resolve => setTimeout(resolve, 25));
      // Must remain blocked behind perpsAgentQueues until the forceRotate finishes rather than signing with ensured1.
      expect(l1Settled).toBe(false);

      releaseRotate();
      const rotated = await rotatePromise;
      expect(rotated.agentAddress).not.toBe(ensured1.agentAddress);

      const postRotate = await l1Result;
      expect(postRotate).toEqual({
        ok: false,
        err: expect.objectContaining({ message: expect.stringContaining('AGENT_NOT_APPROVED') })
      });

      await vault.markPerpsAgentApproved(TEST_ACC_PUB, 0, 'mainnet', rotated.agentAddress);
      const signed = await vault.signPerpsL1Action(TEST_ACC_PUB, 0, 'mainnet', closeAction, { closeOnly: true });
      expect(signed.agentAddress).toBe(rotated.agentAddress);
    } finally {
      storageSetHook = null;
    }
  });

  it('fast-paths already-approved ensurePerpsAgent without decrypting EVM key, allocating nonces, or signing', async () => {
    const vault = await createSeededVault();
    const ensured = await vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet');
    expect(ensured.alreadyApproved).toBe(false);
    expect(ensured.approveAgentAction).toBeDefined();
    expect(ensured.signature).toBeDefined();
    expect(typeof ensured.nonce).toBe('number');

    await vault.markPerpsAgentApproved(TEST_ACC_PUB, 0, 'mainnet', ensured.agentAddress);

    let storageWrites = 0;
    const fetchEvmSpy = jest.spyOn(
      vault as unknown as { fetchEvmPrivateKeyForPerps: (accountPublicKey: string) => Promise<Hex> },
      'fetchEvmPrivateKeyForPerps'
    );
    try {
      storageSetHook = () => {
        storageWrites += 1;
      };

      const fast = await vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet');
      expect(fast).toEqual({
        agentAddress: ensured.agentAddress,
        alreadyApproved: true
      });
      expect(fast.approveAgentAction).toBeUndefined();
      expect(fast.signature).toBeUndefined();
      expect(fast.nonce).toBeUndefined();
      expect(storageWrites).toBe(0);
      expect(fetchEvmSpy).not.toHaveBeenCalled();

      // forceRotate still rotates key, persists unapproved record, and signs approveAgent.
      const rotated = await vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet', { forceRotate: true });
      expect(rotated.alreadyApproved).toBe(false);
      expect(rotated.agentAddress).not.toBe(ensured.agentAddress);
      expect(rotated.approveAgentAction).toBeDefined();
      expect(rotated.signature).toBeDefined();
      expect(typeof rotated.nonce).toBe('number');
      expect(storageWrites).toBeGreaterThan(0);
      expect(fetchEvmSpy).toHaveBeenCalledTimes(1);
    } finally {
      storageSetHook = null;
      fetchEvmSpy.mockRestore();
    }
  });

  it('rejects sub-bps approveBuilderFee rounding escapes and unauthorized L1 order/modify builder payloads', async () => {
    const vault = await createSeededVault();
    const ensured = await vault.ensurePerpsAgent(TEST_ACC_PUB, 0, 'mainnet');
    await vault.markPerpsAgentApproved(TEST_ACC_PUB, 0, 'mainnet', ensured.agentAddress);

    await expect(
      vault.signPerpsUserAction(
        TEST_ACC_PUB,
        0,
        'mainnet',
        {
          type: 'approveBuilderFee',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          maxFeeRate: '0.0149%',
          builder: FORWARDER,
          nonce: 1
        },
        { closeOnly: false, allowedBuilder: FORWARDER, maxBuilderFeeBps: 1 }
      )
    ).rejects.toThrow(PublicError);

    await expect(
      vault.signPerpsUserAction(
        TEST_ACC_PUB,
        0,
        'mainnet',
        {
          type: 'approveBuilderFee',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          maxFeeRate: '0.0049%',
          builder: FORWARDER,
          nonce: 1
        },
        { closeOnly: false, allowedBuilder: FORWARDER, maxBuilderFeeBps: 0 }
      )
    ).rejects.toThrow(PublicError);

    const openWithBuilder = {
      type: 'order',
      orders: [{ a: 0, b: true, p: '100000', s: '0.01', r: false, t: { limit: { tif: 'Gtc' } } }],
      grouping: 'na',
      builder: { b: FORWARDER.toLowerCase(), f: 50 }
    };
    await expect(
      vault.signPerpsL1Action(TEST_ACC_PUB, 0, 'mainnet', openWithBuilder, {
        closeOnly: false,
        allowedBuilder: FORWARDER,
        maxBuilderFeeBps: 4
      })
    ).rejects.toThrow(PublicError);

    await expect(
      vault.signPerpsL1Action(
        TEST_ACC_PUB,
        0,
        'mainnet',
        {
          type: 'modify',
          oid: 1,
          order: { a: 0, b: true, p: '100000', s: '0.01', r: false, t: { limit: { tif: 'Gtc' } } },
          builder: { b: FORWARDER, f: 10 }
        },
        { closeOnly: false, allowedBuilder: FORWARDER, maxBuilderFeeBps: 5 }
      )
    ).rejects.toThrow(PublicError);

    const signedOrder = await vault.signPerpsL1Action(TEST_ACC_PUB, 0, 'mainnet', openWithBuilder, {
      closeOnly: false,
      allowedBuilder: FORWARDER,
      maxBuilderFeeBps: 5
    });
    expect(signedOrder.agentAddress).toBe(ensured.agentAddress);
  });

  it('rejects cross-network hyperliquidChain and malformed signatureChainId in signPerpsUserAction and binds defaults', async () => {
    const vault = await createSeededVault();
    await expect(
      vault.signPerpsUserAction(
        TEST_ACC_PUB,
        0,
        'testnet',
        {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: FORWARDER,
          amount: '25',
          time: Date.now()
        },
        { closeOnly: true, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
      )
    ).rejects.toThrow(PublicError);
    expect(mockVerifyProtector).not.toHaveBeenCalled();

    await expect(
      vault.signPerpsUserAction(
        TEST_ACC_PUB,
        0,
        'testnet',
        {
          type: 'withdraw3',
          hyperliquidChain: 'Testnet',
          signatureChainId: '0xa4b1',
          destination: FORWARDER,
          amount: '25',
          time: Date.now()
        },
        { closeOnly: true, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
      )
    ).rejects.toThrow(PublicError);
    expect(mockVerifyProtector).not.toHaveBeenCalled();

    await expect(
      vault.signPerpsUserAction(
        TEST_ACC_PUB,
        0,
        'testnet',
        {
          type: 'withdraw3',
          hyperliquidChain: 'Testnet',
          signatureChainId: '0x66eee_evil' as Hex,
          destination: FORWARDER,
          amount: '25',
          time: Date.now()
        },
        { closeOnly: true, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
      )
    ).rejects.toThrow(PublicError);
    expect(mockVerifyProtector).not.toHaveBeenCalled();

    const defaulted = await vault.signPerpsUserAction(
      TEST_ACC_PUB,
      0,
      'testnet',
      {
        type: 'usdClassTransfer',
        amount: '10',
        toPerp: true,
        nonce: 1
      },
      { closeOnly: false, maxBuilderFeeBps: 0 }
    );
    expect(defaulted.action.hyperliquidChain).toBe('Testnet');
    expect(defaulted.action.signatureChainId).toBe('0x66eee');

    const mainnetA4b1 = await vault.signPerpsUserAction(
      TEST_ACC_PUB,
      0,
      'mainnet',
      {
        type: 'usdClassTransfer',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0xa4b1',
        amount: '10',
        toPerp: true,
        nonce: 2
      },
      { closeOnly: false, maxBuilderFeeBps: 0 }
    );
    expect(mainnetA4b1.action.hyperliquidChain).toBe('Mainnet');
    expect(mainnetA4b1.action.signatureChainId).toBe('0xa4b1');
  });
});
