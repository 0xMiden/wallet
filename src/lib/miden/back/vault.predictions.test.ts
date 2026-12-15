import { encodeAbiParameters, encodeFunctionData, recoverTypedDataAddress, type Address, type Hex } from 'viem';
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
import { derivePredictionsBurnerKey } from 'lib/miden/predictions-key/derive';
import * as Repo from 'lib/miden/repo';
import type { PerpsCctpFundingConfig, RelayConfig } from 'lib/remote-config/schema';
import { encodeHookFrame } from 'lib/usdcx/executor';
import { ERC20_APPROVE_ABI, TOKEN_MESSENGER_WITH_FEES_ABI } from 'lib/usdcx/protocol';

import { PublicError } from './defaults';
import { encryptAndSaveMany, fetchAndDecryptOne, isStored, savePlain } from './safe-storage';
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

const mockGetMidenClient = jest.fn(async () => {
  throw new Error('WASM client must NEVER be initialized on Predictions hot paths');
});
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: () => mockGetMidenClient(),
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

const mockVerifyProtector = jest.fn(async () => {});
jest.mock('lib/miden/repo', () => {
  const rows: Array<Record<string, unknown>> = [];
  return {
    __predictionsRows: rows,
    transactions: {
      where: () => ({ anyOf: () => ({ filter: () => ({ limit: () => ({ toArray: async () => [] }) }) }) }),
      filter: () => ({ toArray: async () => [] })
    },
    perpsTransfers: {
      filter: () => ({ first: async () => undefined }),
      clear: async () => {}
    },
    predictionsTransfers: {
      filter: (fn: (r: Record<string, unknown>) => boolean) => ({
        first: async () => rows.find(fn)
      }),
      clear: async () => {
        rows.length = 0;
      }
    }
  };
});

const TEST_ROOT_EVM_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TEST_ACC_PUB = '0xaccpubkey0001';
const TEST_PASSWORD = 'correct-horse-battery';
const SPOT_USDC_ID = '0x6d1e7cde53ba9467b783cb7c530ce054';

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

async function createSeededVaultWithKey(): Promise<{ vault: Vault; vaultKey: CryptoKey }> {
  for (const key of Object.keys(memoryStore)) delete memoryStore[key];
  const vaultKeyBytes = Passworder.generateVaultKey();
  const vaultKey = await Passworder.importVaultKey(vaultKeyBytes);
  await savePlain('vault_key_password', await Passworder.encryptVaultKeyWithPassword(vaultKeyBytes, TEST_PASSWORD));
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
  return {
    vault: new (Vault as unknown as new (key: CryptoKey) => Vault)(vaultKey),
    vaultKey
  };
}

async function createSeededVault(): Promise<Vault> {
  const { vault } = await createSeededVaultWithKey();
  return vault;
}

describe('Vault Predictions key management and hardened HIP-4 signing', () => {
  let spyVerifyProtector: jest.SpyInstance;

  beforeEach(() => {
    mockGetMidenClient.mockClear();
    mockVerifyProtector.mockClear();
    (Repo as unknown as { __predictionsRows: unknown[] }).__predictionsRows.length = 0;
    spyVerifyProtector = jest.spyOn(Vault, 'verifyProtector').mockImplementation(mockVerifyProtector);
  });

  afterEach(() => {
    spyVerifyProtector.mockRestore();
  });

  it('derives distinct unlinkable burners from Perps without touching WASM and keeps private keys out of metadata', async () => {
    const vault = await createSeededVault();
    const initial = await vault.listPredictionsBurners(TEST_ACC_PUB);
    expect(initial).toHaveLength(1);
    expect(initial[0]!.address).toBe(derivePredictionsBurnerKey(TEST_ROOT_EVM_KEY, 0).address);
    expect(initial[0]!.address.toLowerCase()).not.toBe(
      derivePerpsBurnerKey(TEST_ROOT_EVM_KEY, 0).address.toLowerCase()
    );
    expect(JSON.stringify(initial)).not.toContain(derivePredictionsBurnerKey(TEST_ROOT_EVM_KEY, 0).privateKey.slice(2));

    const b1 = await vault.createPredictionsBurner(TEST_ACC_PUB, 'Election');
    expect(b1.index).toBe(1);
    expect(b1.alias).toBe('Election');

    await vault.renamePredictionsBurner(TEST_ACC_PUB, 1, 'Macro');
    await vault.restorePredictionsBurners(TEST_ACC_PUB, [{ index: 0, activatedOnHyperCore: true }, { index: 2 }]);
    const preview = await vault.previewPredictionsBurnerAddresses(TEST_ACC_PUB, 4, 2);
    expect(preview).toEqual([
      { index: 4, address: derivePredictionsBurnerKey(TEST_ROOT_EVM_KEY, 4).address },
      { index: 5, address: derivePredictionsBurnerKey(TEST_ROOT_EVM_KEY, 5).address }
    ]);

    const listed = await vault.listPredictionsBurners(TEST_ACC_PUB);
    expect(listed.map(b => [b.index, b.alias, b.activatedOnHyperCore])).toEqual([
      [0, expect.any(String), true],
      [1, 'Macro', undefined],
      [2, expect.any(String), undefined]
    ]);
    expect(mockGetMidenClient).not.toHaveBeenCalled();
  });

  it('prepares agent with agentName="Bread", enforces HIP-4 & Close-Only rules before incrementing nonce HWM', async () => {
    const { vault, vaultKey } = await createSeededVaultWithKey();
    const ensured = await vault.ensurePredictionsAgent(TEST_ACC_PUB, 0, 'mainnet');
    expect(ensured.approveAgentAction?.agentName).toBe('Bread');
    expect(ensured.alreadyApproved).toBe(false);

    const { typedData } = hashPerpsUserAction('mainnet', ensured.approveAgentAction!);
    const sigHex =
      `${ensured.signature!.r}${ensured.signature!.s.slice(2)}${ensured.signature!.v === 27 ? '1b' : '1c'}` as Hex;
    const approveSigner = await recoverTypedDataAddress({ ...typedData, signature: sigHex });
    expect(approveSigner.toLowerCase()).toBe(derivePredictionsBurnerKey(TEST_ROOT_EVM_KEY, 0).address.toLowerCase());

    await expect(
      vault.signPredictionsL1Action(
        TEST_ACC_PUB,
        0,
        'mainnet',
        {
          type: 'order',
          orders: [{ a: 100_000_050, b: false, p: '0.55', s: '10', r: false, t: { limit: { tif: 'Ioc' } } }],
          grouping: 'na'
        },
        { closeOnly: true }
      )
    ).rejects.toThrow('AGENT_NOT_APPROVED');

    await vault.markPredictionsAgentApproved(TEST_ACC_PUB, 0, 'mainnet', ensured.agentAddress);

    const fastPath = await vault.ensurePredictionsAgent(TEST_ACC_PUB, 0, 'mainnet');
    expect(fastPath).toEqual({
      agentAddress: ensured.agentAddress,
      alreadyApproved: true
    });

    const nonceKey = `vault_predictionsnoncehwm_${TEST_ACC_PUB.toLowerCase()}:0:mainnet`;
    expect(await isStored(nonceKey)).toBe(true);
    const hwmBefore = await fetchAndDecryptOne<number>(nonceKey, vaultKey);
    expect(typeof hwmBefore).toBe('number');

    // Failed L1 validation (buy in closeOnly) or vaultAddress must reject before bumping nonce HWM.
    await expect(
      vault.signPredictionsL1Action(
        TEST_ACC_PUB,
        0,
        'mainnet',
        {
          type: 'order',
          orders: [{ a: 100_000_050, b: true, p: '0.55', s: '10', r: false, t: { limit: { tif: 'Gtc' } } }],
          grouping: 'na'
        },
        { closeOnly: true }
      )
    ).rejects.toThrow(PublicError);
    expect(await fetchAndDecryptOne<number>(nonceKey, vaultKey)).toBe(hwmBefore);

    await expect(
      vault.signPredictionsL1Action(
        TEST_ACC_PUB,
        0,
        'mainnet',
        {
          type: 'order',
          orders: [{ a: 100_000_050, b: false, p: '0.55', s: '10', r: false, t: { limit: { tif: 'Ioc' } } }],
          grouping: 'na'
        },
        { closeOnly: true, vaultAddress: FORWARDER }
      )
    ).rejects.toThrow(PublicError);
    expect(await fetchAndDecryptOne<number>(nonceKey, vaultKey)).toBe(hwmBefore);

    const sellAction = {
      type: 'order',
      orders: [{ a: 100_000_050, b: false, p: '0.55', s: '10', r: false, t: { limit: { tif: 'Ioc' } } }],
      grouping: 'na'
    };
    const r1 = await vault.signPredictionsL1Action(TEST_ACC_PUB, 0, 'mainnet', sellAction, { closeOnly: true });
    const r2 = await vault.signPredictionsL1Action(TEST_ACC_PUB, 0, 'mainnet', sellAction, { closeOnly: true });
    expect(r1.nonce).toBeGreaterThan(hwmBefore);
    expect(r2.nonce).toBeGreaterThan(r1.nonce);
    expect(await fetchAndDecryptOne<number>(nonceKey, vaultKey)).toBe(r2.nonce);

    const l1Typed = hashPerpsL1Action('mainnet', sellAction, r1.nonce).typedData;
    const recovered = await recoverTypedDataAddress({
      domain: HYPERLIQUID_L1_DOMAIN,
      types: HYPERLIQUID_L1_TYPES,
      primaryType: 'Agent',
      message: l1Typed.message,
      signature: r1.rawHex
    });
    expect(recovered.toLowerCase()).toBe(ensured.agentAddress.toLowerCase());
    expect(mockGetMidenClient).not.toHaveBeenCalled();
  });

  it('derives burner first, hardcodes AuthPurpose, overrides chain fields unconditionally, and checks protector on user actions', async () => {
    const vault = await createSeededVault();
    const burner0 = derivePredictionsBurnerKey(TEST_ROOT_EVM_KEY, 0).address;
    const mainnetNonceKey = `vault_predictionsnoncehwm_${TEST_ACC_PUB.toLowerCase()}:0:mainnet`;
    expect(await isStored(mainnetNonceKey)).toBe(false);

    // Non-self withdraw3 fails BEFORE verifyProtector is called!
    await expect(
      vault.signPredictionsUserAction(
        TEST_ACC_PUB,
        0,
        'mainnet',
        {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: FORWARDER,
          amount: '15',
          time: Date.now()
        },
        { closeOnly: true, spotUsdcTokenId: SPOT_USDC_ID, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
      )
    ).rejects.toThrow(PublicError);
    expect(mockVerifyProtector).not.toHaveBeenCalled();
    expect(await isStored(mainnetNonceKey)).toBe(false);

    // Mismatched hyperliquidChain or non-canonical signatureChainId on testnet rejects BEFORE verifyProtector is called.
    await expect(
      vault.signPredictionsUserAction(
        TEST_ACC_PUB,
        0,
        'testnet',
        {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: burner0.toLowerCase() as Address,
          amount: '25',
          time: 123
        },
        { closeOnly: true, spotUsdcTokenId: SPOT_USDC_ID, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
      )
    ).rejects.toThrow(PublicError);
    expect(mockVerifyProtector).not.toHaveBeenCalled();

    await expect(
      vault.signPredictionsUserAction(
        TEST_ACC_PUB,
        0,
        'testnet',
        {
          type: 'withdraw3',
          hyperliquidChain: 'Testnet',
          signatureChainId: '0xa4b1',
          destination: burner0.toLowerCase() as Address,
          amount: '25',
          time: 123
        },
        { closeOnly: true, spotUsdcTokenId: SPOT_USDC_ID, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
      )
    ).rejects.toThrow(PublicError);
    expect(mockVerifyProtector).not.toHaveBeenCalled();

    // Valid self-withdraw on testnet defaults omitted chain metadata to Testnet + 0x66eee and uses 'predictions-withdraw'.
    const withdrawSigned = await vault.signPredictionsUserAction(
      TEST_ACC_PUB,
      0,
      'testnet',
      {
        type: 'withdraw3',
        destination: burner0.toLowerCase() as Address,
        amount: '25',
        time: 123
      } as HyperliquidUserActionPayload,
      { closeOnly: true, spotUsdcTokenId: SPOT_USDC_ID, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
    );
    expect(mockVerifyProtector).toHaveBeenCalledTimes(1);
    expect(mockVerifyProtector).toHaveBeenLastCalledWith(TEST_PASSWORD, 'predictions-withdraw');
    expect(await isStored(mainnetNonceKey)).toBe(false);
    expect(withdrawSigned.burnerAddress).toBe(burner0);
    expect(withdrawSigned.action.hyperliquidChain).toBe('Testnet');
    expect(withdrawSigned.action.signatureChainId).toBe('0x66eee');

    // SpotSend checks protector with hardcoded 'predictions-spot-send' and fails closed before verifyProtector if spotUsdcTokenId missing.
    await expect(
      vault.signPredictionsUserAction(
        TEST_ACC_PUB,
        0,
        'mainnet',
        {
          type: 'spotSend',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: FORWARDER,
          token: `USDC:${SPOT_USDC_ID}`,
          amount: '10',
          time: Date.now()
        },
        { closeOnly: true, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
      )
    ).rejects.toThrow(PublicError);
    expect(mockVerifyProtector).toHaveBeenCalledTimes(1);
    expect(await isStored(mainnetNonceKey)).toBe(false);

    // Failed protector does not allocate nonce HWM.
    mockVerifyProtector.mockRejectedValueOnce(new PublicError('Invalid password'));
    await expect(
      vault.signPredictionsUserAction(
        TEST_ACC_PUB,
        0,
        'mainnet',
        {
          type: 'spotSend',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: FORWARDER,
          token: `USDC:${SPOT_USDC_ID}`,
          amount: '10',
          time: Date.now()
        },
        { closeOnly: true, spotUsdcTokenId: SPOT_USDC_ID, maxBuilderFeeBps: 0, credential: 'bad' }
      )
    ).rejects.toThrow('Invalid password');
    expect(mockVerifyProtector).toHaveBeenCalledTimes(2);
    expect(mockVerifyProtector).toHaveBeenLastCalledWith('bad', 'predictions-spot-send');
    expect(await isStored(mainnetNonceKey)).toBe(false);

    await vault.signPredictionsUserAction(
      TEST_ACC_PUB,
      0,
      'mainnet',
      {
        type: 'spotSend',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        destination: FORWARDER,
        token: `USDC:${SPOT_USDC_ID}`,
        amount: '10',
        time: Date.now()
      },
      { closeOnly: true, spotUsdcTokenId: SPOT_USDC_ID, maxBuilderFeeBps: 0, credential: TEST_PASSWORD }
    );
    expect(mockVerifyProtector).toHaveBeenCalledTimes(3);
    expect(mockVerifyProtector).toHaveBeenLastCalledWith(TEST_PASSWORD, 'predictions-spot-send');
    expect(await isStored(mainnetNonceKey)).toBe(true);

    const platformCredential = { credentialId: 'AQIDBA', prfSecret: 'B'.repeat(43) };
    await vault.signPredictionsUserAction(
      TEST_ACC_PUB,
      0,
      'mainnet',
      {
        type: 'spotSend',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        destination: FORWARDER,
        token: `USDC:${SPOT_USDC_ID}`,
        amount: '10',
        time: Date.now()
      },
      { closeOnly: true, spotUsdcTokenId: SPOT_USDC_ID, maxBuilderFeeBps: 0, platformCredential }
    );
    expect(mockVerifyProtector).toHaveBeenCalledTimes(4);
    expect(mockVerifyProtector).toHaveBeenLastCalledWith(undefined, 'predictions-spot-send', platformCredential);
  });

  it('signs validated Arbitrum Calibur CCTP batch under Predictions burner key and blocks batch in Close-Only', async () => {
    const vault = await createSeededVault();
    const burner = derivePredictionsBurnerKey(TEST_ROOT_EVM_KEY, 0).address;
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

    const res = await vault.signPredictionsBurnerEvmOp(TEST_ACC_PUB, 0, batchReq, {
      cctpConfig: CCTP,
      relayConfig: RELAY,
      closeOnly: false
    });
    expect(res).toMatchObject({ op: 'batch', signature: expect.stringMatching(/^0x[0-9a-f]+$/) });

    await expect(
      vault.signPredictionsBurnerEvmOp(TEST_ACC_PUB, 0, batchReq, {
        cctpConfig: CCTP,
        relayConfig: RELAY,
        closeOnly: true
      })
    ).rejects.toThrow(PublicError);
  });

  it('blocks removeSeedPhrase when an active non-restored predictionsTransfer exists and ignores restored rows', async () => {
    const vault = await createSeededVault();
    const rows = (Repo as unknown as { __predictionsRows: Array<Record<string, unknown>> }).__predictionsRows;
    rows.push({ id: 'active-pred', status: 'settling', restoredFromBackup: false });
    await expect(vault.removeSeedPhrase()).rejects.toThrow(PublicError);

    rows[0]!.restoredFromBackup = true;
    await expect(vault.removeSeedPhrase()).rejects.toThrow(/WASM|seedRemovalFailed/);
    expect(mockGetMidenClient).toHaveBeenCalled();
  });
});
