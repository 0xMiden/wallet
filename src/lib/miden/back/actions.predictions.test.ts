import type { Address, Hex } from 'viem';

import { PublicError } from 'lib/miden/back/defaults';
import { accountsUpdated } from 'lib/miden/back/store';
import type { PredictionsBurnerMetadata } from 'lib/miden/predictions-key/derive';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { ensurePredictionsBackendEligibility, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { RelayConfig } from 'lib/remote-config/schema';
import type { RelaySignRequest } from 'lib/shared/types';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import { midenAccountHexToXReserveRecipient } from 'lib/usdcx/recipient';

import * as Actions from './actions';

const TEST_ACC_PUB = 'mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqz8z9c';
const TEST_ACC_HEX = '0x00112233445566778899aabbccddee';
const TEST_EXECUTOR: Address = '0x1111111111111111111111111111111111111111';
const TEST_HANDLER: Address = '0x2222222222222222222222222222222222222222';
const TEST_BUILDER: Address = '0x3333333333333333333333333333333333333333';
const TEST_BURNER_ADDR: Address = '0x4444444444444444444444444444444444444444';
const TEST_AGENT_ADDR: Address = '0x5555555555555555555555555555555555555555';
const TEST_SPOT_USDC_ID = '0x6d1e7cde53ba9467b783cb7c530ce054';

const mockGetMidenClient = jest.fn(async () => {
  throw new Error('WASM must not be initialized on Predictions hot paths');
});
jest.mock('lib/miden/sdk/miden-client', () => ({
  getMidenClient: () => mockGetMidenClient(),
  resetMidenClient: jest.fn(async () => {}),
  installRealmKeystore: jest.fn(),
  uninstallRealmKeystore: jest.fn(),
  withWasmClientLock: jest.fn(async (fn: () => Promise<unknown>) => fn()),
  assertWasmHoldCurrent: jest.fn()
}));

jest.mock('lib/miden/sdk/helpers', () => ({
  sameWalletAccountId: jest.fn(() => {
    throw new Error('sameWalletAccountId must not be called on Predictions hot paths');
  })
}));

jest.mock('lib/miden-chain/constants', () => ({
  ...jest.requireActual('lib/miden-chain/constants'),
  ensureSdkWasmReady: jest.fn(async () => {})
}));

jest.mock('lib/usdcx/deposit-target', () => ({
  usdcxRemoteRecipientFor: jest.fn((ref: string) => `0x00000000000000000000000000000000${ref.slice(0, 8)}` as Hex)
}));

jest.mock('lib/backup/refresh', () => ({
  deleteBackupProfile: jest.fn(),
  onBackupLock: jest.fn(),
  runBackupRefresh: jest.fn()
}));
jest.mock('lib/biometric', () => ({ discardRevealApproval: jest.fn(async () => {}) }));
jest.mock('lib/miden/back/recovery-authorization', () => ({ clearRecoveryAuthorizations: jest.fn() }));
jest.mock('lib/miden/back/guardian-recovery', () => ({
  maybeStartGuardianRecovery: jest.fn(),
  releaseGuardianRecoveriesOnLock: jest.fn()
}));

const mockVault = {
  listPredictionsBurners: jest.fn<Promise<PredictionsBurnerMetadata[]>, [string]>(),
  createPredictionsBurner: jest.fn<Promise<PredictionsBurnerMetadata>, [string, string?]>(),
  renamePredictionsBurner: jest.fn<Promise<PredictionsBurnerMetadata[]>, [string, number, string]>(),
  restorePredictionsBurners: jest.fn(),
  previewPredictionsBurnerAddresses: jest.fn(),
  ensurePredictionsAgent: jest.fn(),
  markPredictionsAgentApproved: jest.fn<Promise<void>, [string, number, 'mainnet' | 'testnet', Address]>(),
  signPredictionsL1Action: jest.fn(),
  signPredictionsUserAction: jest.fn(),
  signPredictionsBurnerEvmOp: jest.fn(),
  consumePerpsAccountsUpdate: jest.fn(),
  retire: jest.fn()
};

let currentStoreVault: unknown = mockVault;
jest.mock('lib/miden/back/store', () => ({
  toFront: jest.fn(),
  inited: jest.fn(),
  locked: jest.fn(),
  unlocked: jest.fn(),
  settingsUpdated: jest.fn(),
  seedPhraseStatusUpdated: jest.fn(),
  accountsUpdated: jest.fn(),
  currentAccountUpdated: jest.fn(),
  store: { getState: () => ({ vault: currentStoreVault }) },
  withInited: async <T>(fn: () => Promise<T> | T) => fn(),
  withUnlocked: async <T>(fn: (s: { vault: typeof mockVault }) => Promise<T> | T) => fn({ vault: mockVault })
}));

let mockPlatform: 'ios' | 'android' | 'extension' | 'desktop' = 'extension';
jest.mock('lib/remote-config/availability', () => ({
  detectPerpsPlatform: () => mockPlatform
}));

const baseRelayConfig: RelayConfig = {
  baseUrl: 'https://relay.example.com',
  calibur: {
    address: '0x6666666666666666666666666666666666666666',
    runtimeHash: `0x${'ab'.repeat(32)}`,
    domainName: 'Calibur',
    domainVersion: '1'
  },
  maxFee: { l1: 5_000_000, l2: 1_000_000 },
  executor: TEST_EXECUTOR
};

let mockSnapshot: BridgeConfigSnapshot;
let mockEligibilityResult: { allowed: boolean; reason?: string };

jest.mock('lib/remote-config/runtime', () => ({
  initBridgeConfig: jest.fn(async () => mockSnapshot),
  getBridgeConfigSnapshot: () => mockSnapshot,
  ensurePerpsBackendEligibility: jest.fn(async () => mockEligibilityResult),
  ensurePredictionsBackendEligibility: jest.fn(async () => mockEligibilityResult)
}));

jest.mock('lib/remote-config/values', () => ({
  getRelayChain: jest.fn(() => null),
  selectPerpsConfig: (s: BridgeConfigSnapshot | null | undefined) => s?.config?.perps ?? null,
  selectPerpsRelayConfig: (s: BridgeConfigSnapshot | null | undefined) =>
    s?.config?.perps?.funding?.cctp?.relay ?? s?.config?.relay ?? null,
  selectPredictionsConfig: (s: BridgeConfigSnapshot | null | undefined) => s?.config?.predictions ?? null,
  selectPredictionsRelayConfig: (s: BridgeConfigSnapshot | null | undefined) =>
    s?.config?.predictions?.funding?.cctp?.relay ?? s?.config?.relay ?? null
}));

function makeSnapshot(
  opts: {
    featuresPredictions?: boolean;
    platformEnabled?: boolean;
    includePredictions?: boolean;
    isTestnet?: boolean;
    includeCctp?: boolean;
    includeRelay?: boolean;
    includeExecutorChain?: boolean;
  } = {}
): BridgeConfigSnapshot {
  const includePredictions = opts.includePredictions ?? true;
  const isTestnet = opts.isTestnet ?? false;
  const network = isTestnet ? 'testnet' : 'mainnet';
  const includeCctp = opts.includeCctp ?? true;
  const includeRelay = opts.includeRelay ?? true;
  const includeExecutorChain = opts.includeExecutorChain ?? true;
  return {
    status: 'ready',
    network,
    derived: null,
    lastFetch: { at: 1, ok: true },
    geo: undefined,
    config: {
      version: 1,
      network,
      'bridge-providers': { epoch: {}, agglayer: {}, usdcx: { midenDomain: 100 } },
      supportedEvmChains: {
        ...(includeExecutorChain
          ? {
              ethereum: {
                chainId: 1,
                bridges: {
                  usdcx: {
                    domain: 0,
                    tokens: { USDC: { contractAddress: '0x7777777777777777777777777777777777777777' } },
                    deposit: { route: 'xreserve', xReserve: TEST_EXECUTOR },
                    executor: { address: TEST_EXECUTOR, handler: TEST_HANDLER },
                    depositEnabled: true,
                    withdrawEnabled: true
                  }
                }
              }
            }
          : {}),
        arbitrum: {
          chainId: 42161,
          bridges: {
            usdcx: {
              domain: 3,
              tokens: { USDC: { contractAddress: '0x8888888888888888888888888888888888888888' } },
              deposit: {
                route: 'executor',
                executorChain: 'ethereum',
                tokenMessengerWithFees: '0x9999999999999999999999999999999999999999'
              },
              depositEnabled: true,
              withdrawEnabled: true
            }
          }
        }
      },
      features: {
        earn: true,
        nearIntents: true,
        swap: true,
        relayDeposit: true,
        perps: true,
        predictions: opts.featuresPredictions ?? true
      },
      relay: includeRelay ? baseRelayConfig : undefined,
      predictions: includePredictions
        ? {
            apiUrl: 'https://api.hyperliquid.xyz',
            wsUrl: 'wss://api.hyperliquid.xyz/ws',
            isTestnet,
            builderAddress: TEST_BUILDER,
            maxBuilderFeeBps: 5,
            feeTierNote: '0.05%',
            minOrderNotionalUsd: 10,
            platforms: {
              extension: opts.platformEnabled ?? true,
              desktop: true,
              ios: true,
              android: true
            },
            funding: {
              ...(includeCctp
                ? {
                    cctp: {
                      chainId: 42161,
                      usdc: '0x8888888888888888888888888888888888888888',
                      tokenMessengerWithFees: '0x9999999999999999999999999999999999999999',
                      cctpForwarder: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                      bridge2: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                      hyperEvmDomain: 19,
                      relay: includeRelay ? baseRelayConfig : undefined
                    }
                  }
                : {}),
              nearIntents: {
                enabled: true,
                spotUsdcTokenId: TEST_SPOT_USDC_ID
              }
            }
          }
        : undefined
    }
  } as unknown as BridgeConfigSnapshot;
}

describe('Actions Predictions policy & lock integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    currentStoreVault = mockVault;
    mockPlatform = 'extension';
    mockSnapshot = makeSnapshot();
    mockEligibilityResult = { allowed: true };
  });

  it('forwards spotUsdcTokenId, builderAddress, options, and Close-Only flags into Vault signing methods', async () => {
    const l1Res = {
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 1,
      rawHex: '0x01',
      agentAddress: TEST_AGENT_ADDR
    };
    const userAction = {
      type: 'spotSend' as const,
      hyperliquidChain: 'Mainnet' as const,
      signatureChainId: '0x66eee' as const,
      destination: TEST_EXECUTOR,
      token: `USDC:${TEST_SPOT_USDC_ID}`,
      amount: '5',
      time: 2
    };
    const userRes = {
      action: userAction,
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 2,
      rawHex: '0x02',
      burnerAddress: TEST_BURNER_ADDR
    };

    mockVault.signPredictionsL1Action.mockResolvedValueOnce(l1Res);
    await Actions.predictionsSignL1Action(TEST_ACC_PUB, 0, { type: 'order', orders: [], grouping: 'na' });
    expect(mockVault.signPredictionsL1Action).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      'mainnet',
      { type: 'order', orders: [], grouping: 'na' },
      {
        closeOnly: false,
        vaultAddress: undefined,
        expiresAfter: undefined,
        allowedBuilder: TEST_BUILDER,
        maxBuilderFeeBps: 5
      }
    );

    mockVault.signPredictionsUserAction.mockResolvedValueOnce(userRes);
    await Actions.predictionsSignUserAction(TEST_ACC_PUB, 0, userAction, { credential: 'pw' });
    expect(mockVault.signPredictionsUserAction).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      'mainnet',
      expect.objectContaining({ type: 'spotSend' }),
      {
        closeOnly: false,
        spotUsdcTokenId: TEST_SPOT_USDC_ID,
        allowedBuilder: TEST_BUILDER,
        maxBuilderFeeBps: 5,
        credential: 'pw'
      }
    );

    const platformCredential = { credentialId: 'AQIDBA', prfSecret: 'B'.repeat(43) };
    mockVault.signPredictionsUserAction.mockResolvedValueOnce(userRes);
    await Actions.predictionsSignUserAction(TEST_ACC_PUB, 0, userAction, {
      platformCredential
    });
    expect(mockVault.signPredictionsUserAction).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      'mainnet',
      expect.objectContaining({ type: 'spotSend' }),
      {
        closeOnly: false,
        spotUsdcTokenId: TEST_SPOT_USDC_ID,
        allowedBuilder: TEST_BUILDER,
        maxBuilderFeeBps: 5,
        platformCredential
      }
    );

    mockEligibilityResult = { allowed: false, reason: 'geo' };
    try {
      await expect(Actions.predictionsCreateBurner(TEST_ACC_PUB, 'New')).rejects.toThrow(
        new PublicError('PREDICTIONS_CLOSE_ONLY')
      );

      mockVault.signPredictionsL1Action.mockResolvedValueOnce(l1Res);
      await Actions.predictionsSignL1Action(
        TEST_ACC_PUB,
        0,
        { type: 'cancel', cancels: [] },
        { vaultAddress: TEST_EXECUTOR, expiresAfter: 123 }
      );
      expect(mockVault.signPredictionsL1Action).toHaveBeenLastCalledWith(
        TEST_ACC_PUB,
        0,
        'mainnet',
        { type: 'cancel', cancels: [] },
        {
          closeOnly: true,
          vaultAddress: TEST_EXECUTOR,
          expiresAfter: 123,
          allowedBuilder: TEST_BUILDER,
          maxBuilderFeeBps: 5
        }
      );

      mockVault.signPredictionsUserAction.mockResolvedValueOnce(userRes);
      await Actions.predictionsSignUserAction(TEST_ACC_PUB, 0, userAction, { credential: 'pw' });
      expect(mockVault.signPredictionsUserAction).toHaveBeenLastCalledWith(
        TEST_ACC_PUB,
        0,
        'mainnet',
        expect.objectContaining({ type: 'spotSend' }),
        {
          closeOnly: true,
          spotUsdcTokenId: TEST_SPOT_USDC_ID,
          allowedBuilder: TEST_BUILDER,
          maxBuilderFeeBps: 5,
          credential: 'pw'
        }
      );
    } finally {
      mockEligibilityResult = { allowed: true };
    }
  });

  it('exercises all exported Predictions wrappers and policy gates (not configured, platform disabled, testnet)', async () => {
    const createdBurner: PredictionsBurnerMetadata = {
      index: 1,
      address: TEST_BURNER_ADDR,
      alias: 'Alpha',
      createdAt: 10
    };
    const renamedBurners: PredictionsBurnerMetadata[] = [createdBurner];
    const restoredBurners: PredictionsBurnerMetadata[] = [
      { index: 2, address: TEST_BURNER_ADDR, alias: 'Restored', createdAt: 11 }
    ];
    const previewAddrs = [{ index: 0, address: TEST_BURNER_ADDR }];
    const agentRes = {
      agentAddress: TEST_AGENT_ADDR,
      approveAgentAction: { type: 'approveAgent', agentAddress: TEST_AGENT_ADDR, nonce: 1 },
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 1,
      alreadyApproved: false
    };
    const l1Res = {
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 1,
      rawHex: '0x01',
      agentAddress: TEST_AGENT_ADDR
    };
    const userAction = {
      type: 'spotSend' as const,
      hyperliquidChain: 'Mainnet' as const,
      signatureChainId: '0x66eee' as const,
      destination: TEST_EXECUTOR,
      token: `USDC:${TEST_SPOT_USDC_ID}`,
      amount: '5',
      time: 2
    };
    const userRes = {
      action: userAction,
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 2,
      rawHex: '0x02',
      burnerAddress: TEST_BURNER_ADDR
    };

    mockVault.createPredictionsBurner.mockResolvedValueOnce(createdBurner);
    await expect(Actions.predictionsCreateBurner(TEST_ACC_PUB, 'Alpha')).resolves.toEqual(createdBurner);
    expect(mockVault.createPredictionsBurner).toHaveBeenCalledWith(TEST_ACC_PUB, 'Alpha');

    mockVault.renamePredictionsBurner.mockResolvedValueOnce(renamedBurners);
    await expect(Actions.predictionsRenameBurner(TEST_ACC_PUB, 1, 'Renamed')).resolves.toEqual(renamedBurners);
    expect(mockVault.renamePredictionsBurner).toHaveBeenCalledWith(TEST_ACC_PUB, 1, 'Renamed');

    mockVault.restorePredictionsBurners.mockResolvedValueOnce(restoredBurners);
    await expect(
      Actions.predictionsRestoreBurners(TEST_ACC_PUB, [{ index: 2, activatedOnHyperCore: true }])
    ).resolves.toEqual(restoredBurners);
    expect(mockVault.restorePredictionsBurners).toHaveBeenCalledWith(TEST_ACC_PUB, [
      { index: 2, activatedOnHyperCore: true }
    ]);

    mockVault.previewPredictionsBurnerAddresses.mockResolvedValueOnce(previewAddrs);
    await expect(Actions.predictionsPreviewBurnerAddresses(TEST_ACC_PUB, 0, 1)).resolves.toEqual(previewAddrs);
    expect(mockVault.previewPredictionsBurnerAddresses).toHaveBeenCalledWith(TEST_ACC_PUB, 0, 1);

    mockVault.ensurePredictionsAgent.mockResolvedValueOnce(agentRes);
    await expect(Actions.predictionsEnsureAgent(TEST_ACC_PUB, 0, { forceRotate: true })).resolves.toEqual(agentRes);
    expect(mockVault.ensurePredictionsAgent).toHaveBeenLastCalledWith(TEST_ACC_PUB, 0, 'mainnet', {
      forceRotate: true
    });

    mockVault.markPredictionsAgentApproved.mockResolvedValueOnce(undefined);
    await Actions.predictionsMarkAgentApproved(TEST_ACC_PUB, 0, TEST_AGENT_ADDR);
    expect(mockVault.markPredictionsAgentApproved).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      'mainnet',
      TEST_AGENT_ADDR
    );

    mockSnapshot = makeSnapshot({ includePredictions: false });
    await expect(
      Actions.predictionsSignL1Action(TEST_ACC_PUB, 0, { type: 'order', orders: [], grouping: 'na' })
    ).rejects.toThrow(new PublicError('PREDICTIONS_NOT_CONFIGURED'));

    mockSnapshot = makeSnapshot({ platformEnabled: false });
    await expect(Actions.predictionsCreateBurner(TEST_ACC_PUB, 'Blocked')).rejects.toThrow(
      new PublicError('PREDICTIONS_CLOSE_ONLY')
    );
    mockVault.signPredictionsL1Action.mockResolvedValueOnce(l1Res);
    await Actions.predictionsSignL1Action(TEST_ACC_PUB, 0, { type: 'cancel', cancels: [] });
    expect(mockVault.signPredictionsL1Action).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      'mainnet',
      { type: 'cancel', cancels: [] },
      expect.objectContaining({ closeOnly: true })
    );

    mockSnapshot = makeSnapshot({ isTestnet: true });
    mockVault.ensurePredictionsAgent.mockResolvedValueOnce(agentRes);
    await Actions.predictionsEnsureAgent(TEST_ACC_PUB, 0);
    expect(mockVault.ensurePredictionsAgent).toHaveBeenLastCalledWith(TEST_ACC_PUB, 0, 'testnet', undefined);
    mockVault.markPredictionsAgentApproved.mockResolvedValueOnce(undefined);
    await Actions.predictionsMarkAgentApproved(TEST_ACC_PUB, 0, TEST_AGENT_ADDR);
    expect(mockVault.markPredictionsAgentApproved).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      'testnet',
      TEST_AGENT_ADDR
    );
    mockVault.signPredictionsL1Action.mockResolvedValueOnce(l1Res);
    await Actions.predictionsSignL1Action(TEST_ACC_PUB, 0, { type: 'order', orders: [], grouping: 'na' });
    expect(mockVault.signPredictionsL1Action).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      'testnet',
      { type: 'order', orders: [], grouping: 'na' },
      expect.objectContaining({ closeOnly: false })
    );
    mockVault.signPredictionsUserAction.mockResolvedValueOnce(userRes);
    await Actions.predictionsSignUserAction(TEST_ACC_PUB, 0, userAction);
    expect(mockVault.signPredictionsUserAction).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      'testnet',
      expect.objectContaining({ type: 'spotSend' }),
      expect.objectContaining({ closeOnly: false })
    );
  });

  it('flushes accountsUpdated after a Predictions Vault call', async () => {
    const update = {
      accounts: [{ publicKey: TEST_ACC_PUB, evmAddress: TEST_BURNER_ADDR, hdIndex: 0 }],
      currentAccount: { publicKey: TEST_ACC_PUB, evmAddress: TEST_BURNER_ADDR, hdIndex: 0 }
    };
    mockVault.listPredictionsBurners.mockResolvedValueOnce([]);
    mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(update);
    await Actions.predictionsListBurners(TEST_ACC_PUB);
    expect(mockVault.listPredictionsBurners).toHaveBeenCalledWith(TEST_ACC_PUB);
    expect(jest.mocked(accountsUpdated)).toHaveBeenCalledWith(update);
  });

  it('suppresses accountsUpdated when the store locks or replaces the vault during a Predictions call', async () => {
    const accountsUpdatedMock = jest.mocked(accountsUpdated);
    const staleUpdate = {
      accounts: [{ publicKey: TEST_ACC_PUB, evmAddress: TEST_BURNER_ADDR, hdIndex: 0 }],
      currentAccount: { publicKey: TEST_ACC_PUB, evmAddress: TEST_BURNER_ADDR, hdIndex: 0 }
    };
    const burner: PredictionsBurnerMetadata = { index: 0, address: TEST_BURNER_ADDR, alias: 'Main', createdAt: 1 };

    let release!: (value: PredictionsBurnerMetadata[]) => void;
    mockVault.listPredictionsBurners.mockReturnValueOnce(
      new Promise<PredictionsBurnerMetadata[]>(resolve => {
        release = resolve;
      })
    );
    mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(staleUpdate);

    const pending = Actions.predictionsListBurners(TEST_ACC_PUB);
    currentStoreVault = null;
    release([burner]);
    await pending;

    expect(mockVault.consumePerpsAccountsUpdate).toHaveBeenCalledTimes(1);
    expect(accountsUpdatedMock).not.toHaveBeenCalled();

    let rejectReplaced!: (reason?: unknown) => void;
    mockVault.listPredictionsBurners.mockReturnValueOnce(
      new Promise<PredictionsBurnerMetadata[]>((_, reject) => {
        rejectReplaced = reject;
      })
    );
    mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(staleUpdate);

    const replacedPending = Actions.predictionsListBurners(TEST_ACC_PUB);
    currentStoreVault = { otherVault: true };
    rejectReplaced(new Error('vault replaced during Predictions call'));
    await expect(replacedPending).rejects.toThrow('vault replaced during Predictions call');

    expect(mockVault.consumePerpsAccountsUpdate).toHaveBeenCalledTimes(2);
    expect(accountsUpdatedMock).not.toHaveBeenCalled();
  });

  it('validates CCTP/relay config and forwards withdrawTarget in predictionsSignBurnerEvmOp', async () => {
    const authReq: RelaySignRequest = { op: 'authorization', chainId: 42161, nonce: 0 };
    const batchReq: RelaySignRequest = {
      op: 'batch',
      chainId: 42161,
      calls: [],
      batchNonce: '0',
      salt: `0x${'00'.repeat(32)}`,
      deadline: 1_800_000_000
    };

    mockSnapshot = makeSnapshot({ includeCctp: false });
    await expect(Actions.predictionsSignBurnerEvmOp(TEST_ACC_PUB, 0, authReq)).rejects.toThrow(
      new PublicError('PREDICTIONS_CCTP_NOT_CONFIGURED')
    );

    mockSnapshot = makeSnapshot({ includeRelay: false });
    await expect(Actions.predictionsSignBurnerEvmOp(TEST_ACC_PUB, 0, batchReq)).rejects.toThrow(
      new PublicError('PREDICTIONS_CCTP_NOT_CONFIGURED')
    );
    expect(mockVault.signPredictionsBurnerEvmOp).not.toHaveBeenCalled();

    // Authorization skips withdrawTarget resolution and WASM.
    mockSnapshot = makeSnapshot();
    mockVault.signPredictionsBurnerEvmOp.mockResolvedValueOnce({ op: 'authorization', signature: '0x01' });
    await Actions.predictionsSignBurnerEvmOp(TEST_ACC_PUB, 0, authReq);
    expect(mockVault.signPredictionsBurnerEvmOp).toHaveBeenLastCalledWith(TEST_ACC_PUB, 0, authReq, {
      cctpConfig: expect.objectContaining({ chainId: 42161 }),
      relayConfig: baseRelayConfig,
      closeOnly: false,
      withdrawTarget: undefined
    });
    expect(jest.mocked(ensureSdkWasmReady)).not.toHaveBeenCalled();
    expect(jest.mocked(usdcxRemoteRecipientFor)).not.toHaveBeenCalled();

    // Hex Miden account resolves withdrawTarget deterministically without touching WASM.
    mockVault.signPredictionsBurnerEvmOp.mockResolvedValueOnce({ op: 'batch', signature: '0x02' });
    await Actions.predictionsSignBurnerEvmOp(TEST_ACC_HEX, 0, batchReq);
    expect(jest.mocked(ensureSdkWasmReady)).not.toHaveBeenCalled();
    expect(mockVault.signPredictionsBurnerEvmOp).toHaveBeenLastCalledWith(TEST_ACC_HEX, 0, batchReq, {
      cctpConfig: expect.objectContaining({ chainId: 42161 }),
      relayConfig: baseRelayConfig,
      closeOnly: false,
      withdrawTarget: {
        executorDomain: 0,
        midenDomain: 100,
        executor: TEST_EXECUTOR,
        handler: TEST_HANDLER,
        xReserve: TEST_EXECUTOR,
        usdc: '0x7777777777777777777777777777777777777777',
        expectedMidenRecipient: midenAccountHexToXReserveRecipient(TEST_ACC_HEX)
      }
    });

    // Bech32 Miden account warms WASM and resolves withdrawTarget even under closeOnly: true.
    mockSnapshot = makeSnapshot({ featuresPredictions: false });
    mockVault.signPredictionsBurnerEvmOp.mockResolvedValueOnce({ op: 'batch', signature: '0x03' });
    await Actions.predictionsSignBurnerEvmOp(TEST_ACC_PUB, 0, batchReq);
    expect(jest.mocked(ensureSdkWasmReady)).toHaveBeenCalledTimes(1);
    expect(jest.mocked(usdcxRemoteRecipientFor)).toHaveBeenCalledWith(TEST_ACC_PUB);
    expect(mockVault.signPredictionsBurnerEvmOp).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      batchReq,
      expect.objectContaining({
        closeOnly: true,
        withdrawTarget: expect.objectContaining({
          executorDomain: 0,
          midenDomain: 100,
          expectedMidenRecipient: `0x00000000000000000000000000000000${TEST_ACC_PUB.slice(0, 8)}`
        })
      })
    );

    // Missing executor chain omits withdrawTarget rather than throwing.
    mockSnapshot = makeSnapshot({ includeExecutorChain: false });
    mockVault.signPredictionsBurnerEvmOp.mockResolvedValueOnce({ op: 'batch', signature: '0x04' });
    await Actions.predictionsSignBurnerEvmOp(TEST_ACC_PUB, 0, batchReq);
    expect(mockVault.signPredictionsBurnerEvmOp).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      batchReq,
      expect.objectContaining({ withdrawTarget: undefined })
    );
  });

  it('re-reads refreshed remote config snapshot after ensurePredictionsBackendEligibility resolves', async () => {
    mockSnapshot = makeSnapshot({ featuresPredictions: true, includePredictions: true });
    mockEligibilityResult = { allowed: true };
    mockVault.signPredictionsL1Action.mockResolvedValue({
      signature: { r: '0x1', s: '0x2', v: 27 },
      nonce: 1,
      rawHex: '0x01',
      agentAddress: TEST_AGENT_ADDR
    });

    jest.mocked(ensurePredictionsBackendEligibility).mockImplementationOnce(async () => {
      mockSnapshot = makeSnapshot({ featuresPredictions: false, includePredictions: true });
      return { allowed: true };
    });

    await Actions.predictionsSignL1Action(TEST_ACC_PUB, 0, { type: 'order' });
    expect(mockVault.signPredictionsL1Action).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      'mainnet',
      { type: 'order' },
      expect.objectContaining({ closeOnly: true })
    );

    mockSnapshot = makeSnapshot({ featuresPredictions: true, includePredictions: true });
    jest.mocked(ensurePredictionsBackendEligibility).mockImplementationOnce(async () => {
      mockSnapshot = makeSnapshot({ includePredictions: false });
      return { allowed: true };
    });

    await expect(Actions.predictionsSignL1Action(TEST_ACC_PUB, 0, { type: 'order' })).rejects.toThrow(
      new PublicError('PREDICTIONS_NOT_CONFIGURED')
    );
  });
});
