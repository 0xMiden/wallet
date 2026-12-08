import type { Address, Hex } from 'viem';

import { PublicError } from 'lib/miden/back/defaults';
import { accountsUpdated } from 'lib/miden/back/store';
import type { PredictionsBurnerMetadata } from 'lib/miden/predictions-key/derive';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { RelayConfig } from 'lib/remote-config/schema';

import * as Actions from './actions';

const TEST_ACC_PUB = 'mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqz8z9c';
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

jest.mock('lib/miden/back/store', () => ({
  toFront: jest.fn(),
  inited: jest.fn(),
  locked: jest.fn(),
  unlocked: jest.fn(),
  settingsUpdated: jest.fn(),
  seedPhraseStatusUpdated: jest.fn(),
  accountsUpdated: jest.fn(),
  currentAccountUpdated: jest.fn(),
  store: { getState: () => ({ vault: mockVault }) },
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

function makeSnapshot(opts: { featuresPredictions?: boolean; platformEnabled?: boolean } = {}): BridgeConfigSnapshot {
  return {
    status: 'ready',
    network: 'mainnet',
    derived: null,
    lastFetch: { at: 1, ok: true },
    geo: undefined,
    config: {
      version: 1,
      network: 'mainnet',
      'bridge-providers': { epoch: {}, agglayer: {}, usdcx: { midenDomain: 100 } },
      supportedEvmChains: {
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
        },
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
      relay: baseRelayConfig,
      predictions: {
        apiUrl: 'https://api.hyperliquid.xyz',
        wsUrl: 'wss://api.hyperliquid.xyz/ws',
        isTestnet: false,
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
          cctp: {
            chainId: 42161,
            usdc: '0x8888888888888888888888888888888888888888',
            tokenMessengerWithFees: '0x9999999999999999999999999999999999999999',
            cctpForwarder: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            bridge2: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            hyperEvmDomain: 19,
            relay: baseRelayConfig
          },
          nearIntents: {
            enabled: true,
            spotUsdcTokenId: TEST_SPOT_USDC_ID
          }
        }
      }
    }
  } as unknown as BridgeConfigSnapshot;
}

describe('Actions Predictions policy & lock integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPlatform = 'extension';
    mockSnapshot = makeSnapshot();
    mockEligibilityResult = { allowed: true };
  });

  it('forwards spotUsdcTokenId, builderAddress, and Close-Only flags into Vault signing methods', async () => {
    mockVault.signPredictionsL1Action.mockResolvedValueOnce({
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 1,
      rawHex: '0x01',
      agentAddress: TEST_AGENT_ADDR
    });
    await Actions.predictionsSignL1Action(TEST_ACC_PUB, 0, { type: 'order', orders: [], grouping: 'na' });
    expect(mockVault.signPredictionsL1Action).toHaveBeenCalledWith(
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

    mockEligibilityResult = { allowed: false, reason: 'geo' };
    await expect(Actions.predictionsCreateBurner(TEST_ACC_PUB, 'New')).rejects.toThrow(PublicError);

    mockVault.signPredictionsUserAction.mockResolvedValueOnce({
      action: {
        type: 'spotSend',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        destination: TEST_EXECUTOR,
        token: `USDC:${TEST_SPOT_USDC_ID}`,
        amount: '5',
        time: 2
      },
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 2,
      rawHex: '0x02',
      burnerAddress: TEST_BURNER_ADDR
    });
    await Actions.predictionsSignUserAction(
      TEST_ACC_PUB,
      0,
      {
        type: 'spotSend',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        destination: TEST_EXECUTOR,
        token: `USDC:${TEST_SPOT_USDC_ID}`,
        amount: '5',
        time: 2
      },
      { credential: 'pw' }
    );
    expect(mockVault.signPredictionsUserAction).toHaveBeenCalledWith(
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
  });

  it('invokes Predictions lock listeners synchronously in lockForResetInTurn without awaiting and flushes accountsUpdated', async () => {
    const syncSpy = jest.fn();
    let resolveUnawaited!: () => void;
    const asyncSpy = jest.fn(
      () =>
        new Promise<void>(resolve => {
          resolveUnawaited = resolve;
        })
    );
    const unsub1 = Actions.registerPredictionsLockListener(syncSpy);
    const unsub2 = Actions.registerPredictionsLockListener(() => {
      void asyncSpy();
    });

    await Actions.lockForResetInTurn();

    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(asyncSpy).toHaveBeenCalledTimes(1);
    resolveUnawaited();
    unsub1();
    unsub2();

    const update = {
      accounts: [{ publicKey: TEST_ACC_PUB, evmAddress: TEST_BURNER_ADDR, hdIndex: 0 }],
      currentAccount: { publicKey: TEST_ACC_PUB, evmAddress: TEST_BURNER_ADDR, hdIndex: 0 }
    };
    mockVault.listPredictionsBurners.mockResolvedValueOnce([]);
    mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(update);
    await Actions.predictionsListBurners(TEST_ACC_PUB);
    expect(jest.mocked(accountsUpdated)).toHaveBeenCalledWith(update);
  });
});
