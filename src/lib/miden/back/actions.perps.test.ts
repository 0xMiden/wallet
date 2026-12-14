import type { Address, Hex } from 'viem';

import { getAccountsWriteQueue } from 'lib/miden/back/accounts-write-queue';
import { PublicError } from 'lib/miden/back/defaults';
import { accountsUpdated } from 'lib/miden/back/store';
import type { PerpsBurnerMetadata } from 'lib/miden/perps-key/derive';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { RelayConfig } from 'lib/remote-config/schema';
import type { RelaySignRequest, WalletAccount } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import * as Actions from './actions';

const TEST_ACC_PUB = 'mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqz8z9c';
const TEST_ACC_HEX = '0x00112233445566778899aabbccddee';
const TEST_EXECUTOR: Address = '0x1111111111111111111111111111111111111111';
const TEST_HANDLER: Address = '0x2222222222222222222222222222222222222222';
const TEST_BUILDER: Address = '0x3333333333333333333333333333333333333333';
const TEST_BURNER_ADDR: Address = '0x4444444444444444444444444444444444444444';
const TEST_AGENT_ADDR: Address = '0x5555555555555555555555555555555555555555';

const mockGetMidenClient = jest.fn(async () => {
  throw new Error('WASM must not be initialized on Hyperliquid hot paths');
});
const mockWithWasmClientLock = jest.fn(async (fn: () => Promise<unknown>) => fn());
jest.mock('lib/miden/sdk/miden-client', () => ({
  getMidenClient: () => mockGetMidenClient(),
  resetMidenClient: jest.fn(async () => {}),
  installRealmKeystore: jest.fn(),
  uninstallRealmKeystore: jest.fn(),
  withWasmClientLock: (fn: () => Promise<unknown>) => mockWithWasmClientLock(fn),
  assertWasmHoldCurrent: jest.fn()
}));

const mockSameWalletAccountId = jest.fn(() => {
  throw new Error('sameWalletAccountId must not be called on Perps hot paths');
});
jest.mock('lib/miden/sdk/helpers', () => ({
  sameWalletAccountId: (...args: unknown[]) => (mockSameWalletAccountId as (...a: unknown[]) => boolean)(...args)
}));

const mockEnsureSdkWasmReady = jest.fn(async () => {});
jest.mock('lib/miden-chain/constants', () => ({
  ...jest.requireActual('lib/miden-chain/constants'),
  ensureSdkWasmReady: () => mockEnsureSdkWasmReady()
}));

const mockUsdcxRemoteRecipientFor = jest.fn(
  (ref: string) => `0x00000000000000000000000000000000${ref.slice(0, 8)}` as Hex
);
jest.mock('lib/usdcx/deposit-target', () => ({
  usdcxRemoteRecipientFor: (ref: string) => mockUsdcxRemoteRecipientFor(ref)
}));

jest.mock('lib/backup/refresh', () => ({
  deleteBackupProfile: jest.fn(),
  onBackupLock: jest.fn(),
  runBackupRefresh: jest.fn()
}));
jest.mock('lib/biometric', () => ({
  discardRevealApproval: jest.fn(async () => {})
}));
jest.mock('lib/miden/back/recovery-authorization', () => ({
  clearRecoveryAuthorizations: jest.fn()
}));
jest.mock('lib/miden/back/guardian-recovery', () => ({
  maybeStartGuardianRecovery: jest.fn(),
  releaseGuardianRecoveriesOnLock: jest.fn()
}));

const mockVault: {
  listPerpsBurners: jest.Mock<Promise<PerpsBurnerMetadata[]>, [string]>;
  createPerpsBurner: jest.Mock<Promise<PerpsBurnerMetadata>, [string, string?]>;
  renamePerpsBurner: jest.Mock<Promise<PerpsBurnerMetadata[]>, [string, number, string]>;
  restorePerpsBurners: jest.Mock<
    Promise<PerpsBurnerMetadata[]>,
    [string, Array<{ index: number; activatedOnHyperCore?: boolean }>]
  >;
  previewPerpsBurnerAddresses: jest.Mock;
  ensurePerpsAgent: jest.Mock;
  markPerpsAgentApproved: jest.Mock<Promise<void>, [string, number, 'mainnet' | 'testnet', Address]>;
  signPerpsL1Action: jest.Mock;
  signPerpsUserAction: jest.Mock;
  signPerpsBurnerEvmOp: jest.Mock;
  consumePerpsAccountsUpdate: jest.Mock;
  retire: jest.Mock;
  fetchAccounts?: jest.Mock<Promise<WalletAccount[]>, []>;
  getCurrentAccount?: jest.Mock<Promise<WalletAccount>, []>;
} = {
  listPerpsBurners: jest.fn<Promise<PerpsBurnerMetadata[]>, [string]>(),
  createPerpsBurner: jest.fn<Promise<PerpsBurnerMetadata>, [string, string?]>(),
  renamePerpsBurner: jest.fn<Promise<PerpsBurnerMetadata[]>, [string, number, string]>(),
  restorePerpsBurners: jest.fn<
    Promise<PerpsBurnerMetadata[]>,
    [string, Array<{ index: number; activatedOnHyperCore?: boolean }>]
  >(),
  previewPerpsBurnerAddresses: jest.fn(),
  ensurePerpsAgent: jest.fn(),
  markPerpsAgentApproved: jest.fn<Promise<void>, [string, number, 'mainnet' | 'testnet', Address]>(),
  signPerpsL1Action: jest.fn(),
  signPerpsUserAction: jest.fn(),
  signPerpsBurnerEvmOp: jest.fn(),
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
  store: {
    getState: () => ({ vault: currentStoreVault })
  },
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
  ensurePerpsBackendEligibility: jest.fn(async () => mockEligibilityResult)
}));

jest.mock('lib/remote-config/values', () => ({
  getRelayChain: jest.fn(() => null),
  selectPerpsConfig: (s: BridgeConfigSnapshot | null | undefined) => s?.config?.perps ?? null,
  selectPerpsRelayConfig: (s: BridgeConfigSnapshot | null | undefined) =>
    s?.config?.perps?.funding?.cctp?.relay ?? s?.config?.relay ?? null
}));

function makeSnapshot(
  overrides: {
    featuresPerps?: boolean;
    relayDeposit?: boolean;
    platformEnabled?: boolean;
    network?: 'mainnet' | 'testnet';
  } = {}
): BridgeConfigSnapshot {
  const network = overrides.network ?? 'mainnet';
  const arbChainId = network === 'mainnet' ? 42161 : 421614;
  return {
    status: 'ready',
    network: network === 'mainnet' ? 'mainnet' : 'testnet',
    derived: null,
    lastFetch: { at: 1, ok: true },
    geo: undefined,
    config: {
      version: 1,
      network,
      'bridge-providers': {
        epoch: {},
        agglayer: {},
        usdcx: { midenDomain: 100 }
      },
      supportedEvmChains: {
        ethereum: {
          chainId: network === 'mainnet' ? 1 : 11155111,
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
          chainId: arbChainId,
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
        relayDeposit: overrides.relayDeposit ?? true,
        perps: overrides.featuresPerps ?? true
      },
      relay: baseRelayConfig,
      perps: {
        apiUrl: 'https://api.hyperliquid.xyz',
        wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
        isTestnet: network === 'testnet',
        maxLeverage: 50,
        termsVersion: '2026-12-01',
        builderAddress: TEST_BUILDER,
        maxBuilderFeeBps: 5,
        platforms: {
          ios: overrides.platformEnabled ?? true,
          android: overrides.platformEnabled ?? true,
          extension: overrides.platformEnabled ?? true,
          desktop: overrides.platformEnabled ?? true
        },
        funding: {
          cctp: {
            chainId: arbChainId,
            usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            tokenMessengerWithFees: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf6d',
            cctpForwarder: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf6d',
            bridge2: '0x2Df1c51E09aECF9cacB7bc98cB1742757f163dF7',
            hyperEvmDomain: 999,
            relay: baseRelayConfig
          }
        }
      }
    } as unknown as BridgeConfigSnapshot['config']
  };
}

describe('Actions Perps backend handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete mockVault.fetchAccounts;
    delete mockVault.getCurrentAccount;
    currentStoreVault = mockVault;
    mockPlatform = 'extension';
    mockSnapshot = makeSnapshot();
    mockEligibilityResult = { allowed: true };
  });

  it('keeps Hyperliquid hot paths completely WASM-free and enforces authoritative policy on open orders', async () => {
    const burner: PerpsBurnerMetadata = { index: 0, address: TEST_BURNER_ADDR, alias: 'Main', createdAt: 1 };
    mockVault.listPerpsBurners.mockResolvedValueOnce([burner]);
    mockVault.createPerpsBurner.mockResolvedValueOnce({
      index: 1,
      address: TEST_BURNER_ADDR,
      alias: 'Alt',
      createdAt: 2
    });
    mockVault.ensurePerpsAgent.mockResolvedValueOnce({
      agentAddress: TEST_AGENT_ADDR,
      approveAgentAction: { type: 'approveAgent', agentAddress: TEST_AGENT_ADDR, nonce: 1 },
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 1,
      alreadyApproved: false
    });
    mockVault.signPerpsL1Action.mockResolvedValueOnce({
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 2,
      rawHex: '0x01',
      agentAddress: TEST_AGENT_ADDR
    });
    mockVault.signPerpsUserAction.mockResolvedValueOnce({
      action: { type: 'withdraw3', destination: TEST_BURNER_ADDR, amount: '5', time: 3 },
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 3,
      rawHex: '0x02',
      burnerAddress: TEST_BURNER_ADDR
    });

    await Actions.perpsListBurners(TEST_ACC_PUB);
    await Actions.perpsCreateBurner(TEST_ACC_PUB, 'Alt');
    await Actions.perpsRenameBurner(TEST_ACC_PUB, 1, 'Renamed');
    await Actions.perpsRestoreBurners(TEST_ACC_PUB, [{ index: 2, activatedOnHyperCore: true }]);
    await Actions.perpsEnsureAgent(TEST_ACC_PUB, 0);
    await Actions.perpsMarkAgentApproved(TEST_ACC_PUB, 0, TEST_AGENT_ADDR);
    await Actions.perpsSignL1Action(TEST_ACC_PUB, 0, { type: 'order', orders: [] });
    await Actions.perpsSignUserAction(TEST_ACC_PUB, 0, {
      type: 'withdraw3',
      destination: TEST_BURNER_ADDR,
      amount: '5',
      time: 3
    });

    expect(mockVault.renamePerpsBurner).toHaveBeenCalledWith(TEST_ACC_PUB, 1, 'Renamed');
    expect(mockVault.restorePerpsBurners).toHaveBeenCalledWith(TEST_ACC_PUB, [
      { index: 2, activatedOnHyperCore: true }
    ]);
    expect(mockVault.markPerpsAgentApproved).toHaveBeenCalledWith(TEST_ACC_PUB, 0, 'mainnet', TEST_AGENT_ADDR);

    expect(mockGetMidenClient).not.toHaveBeenCalled();
    expect(mockEnsureSdkWasmReady).not.toHaveBeenCalled();
    expect(mockSameWalletAccountId).not.toHaveBeenCalled();
    expect(mockVault.signPerpsL1Action).toHaveBeenCalledWith(
      TEST_ACC_PUB,
      0,
      'mainnet',
      { type: 'order', orders: [] },
      {
        closeOnly: false,
        allowedBuilder: TEST_BUILDER,
        maxBuilderFeeBps: 5,
        vaultAddress: undefined,
        expiresAfter: undefined
      }
    );
    expect(mockVault.signPerpsUserAction).toHaveBeenCalledWith(
      TEST_ACC_PUB,
      0,
      'mainnet',
      { type: 'withdraw3', destination: TEST_BURNER_ADDR, amount: '5', time: 3 },
      {
        closeOnly: false,
        allowedBuilder: TEST_BUILDER,
        maxBuilderFeeBps: 5,
        credential: undefined,
        authPurpose: undefined
      }
    );

    const platformCredential = { credentialId: 'AQIDBA', prfSecret: 'B'.repeat(43) };
    await Actions.perpsSignUserAction(
      TEST_ACC_PUB,
      0,
      {
        type: 'withdraw3',
        destination: TEST_BURNER_ADDR,
        amount: '5',
        time: 4
      },
      { platformCredential, authPurpose: 'perps-withdraw' }
    );
    expect(mockVault.signPerpsUserAction).toHaveBeenLastCalledWith(
      TEST_ACC_PUB,
      0,
      'mainnet',
      { type: 'withdraw3', destination: TEST_BURNER_ADDR, amount: '5', time: 4 },
      {
        closeOnly: false,
        allowedBuilder: TEST_BUILDER,
        maxBuilderFeeBps: 5,
        credential: undefined,
        platformCredential,
        authPurpose: 'perps-withdraw'
      }
    );
  });

  it('forces closeOnly=true fail-closed across L1, UserAction, EVM ops, and blocks perpsCreateBurner when restricted or platform/feature is off', async () => {
    for (const scenario of [
      () => {
        mockEligibilityResult = { allowed: false, reason: 'restricted' };
      },
      () => {
        mockEligibilityResult = { allowed: true };
        mockSnapshot = makeSnapshot({ featuresPerps: false });
      },
      () => {
        mockEligibilityResult = { allowed: true };
        mockSnapshot = makeSnapshot({ platformEnabled: false });
      }
    ]) {
      jest.clearAllMocks();
      scenario();
      await expect(Actions.perpsCreateBurner(TEST_ACC_PUB, 'Blocked')).rejects.toThrow(PublicError);
      expect(mockVault.createPerpsBurner).not.toHaveBeenCalled();

      mockVault.signPerpsL1Action.mockResolvedValueOnce({
        signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
        nonce: 4,
        rawHex: '0x01',
        agentAddress: TEST_AGENT_ADDR
      });
      await Actions.perpsSignL1Action(TEST_ACC_PUB, 0, { type: 'order', orders: [] });
      expect(mockVault.signPerpsL1Action).toHaveBeenLastCalledWith(
        TEST_ACC_PUB,
        0,
        'mainnet',
        { type: 'order', orders: [] },
        expect.objectContaining({ closeOnly: true })
      );

      mockVault.signPerpsUserAction.mockResolvedValueOnce({
        action: { type: 'withdraw3', destination: TEST_BURNER_ADDR, amount: '5', time: 5 },
        signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
        nonce: 5,
        rawHex: '0x02',
        burnerAddress: TEST_BURNER_ADDR
      });
      await Actions.perpsSignUserAction(TEST_ACC_PUB, 0, {
        type: 'withdraw3',
        destination: TEST_BURNER_ADDR,
        amount: '5',
        time: 5
      });
      expect(mockVault.signPerpsUserAction).toHaveBeenLastCalledWith(
        TEST_ACC_PUB,
        0,
        'mainnet',
        expect.anything(),
        expect.objectContaining({ closeOnly: true })
      );
    }
  });

  it('allows perpsSignBurnerEvmOp in Close-Only mode even when features.relayDeposit is false and resolves withdrawTarget authoritatively', async () => {
    mockEligibilityResult = { allowed: false, reason: 'restricted' };
    mockSnapshot = makeSnapshot({ relayDeposit: false });
    mockVault.signPerpsBurnerEvmOp.mockResolvedValueOnce({
      op: 'batch',
      digest: `0x${'aa'.repeat(32)}`,
      signature: '0xbb'
    });

    const req: RelaySignRequest = {
      op: 'batch',
      chainId: 42161,
      calls: [{ to: '0x8888888888888888888888888888888888888888', value: '0', data: '0x01' }],
      batchNonce: '0',
      salt: `0x${'00'.repeat(32)}`,
      deadline: 9999999999
    };

    // Hex account skips WASM completely; bech32 resolves via ensureSdkWasmReady + usdcxRemoteRecipientFor.
    await Actions.perpsSignBurnerEvmOp(TEST_ACC_HEX, 0, req);
    expect(mockEnsureSdkWasmReady).not.toHaveBeenCalled();
    expect(mockVault.signPerpsBurnerEvmOp).toHaveBeenLastCalledWith(
      TEST_ACC_HEX,
      0,
      req,
      expect.objectContaining({
        closeOnly: true,
        relayConfig: baseRelayConfig,
        withdrawTarget: expect.objectContaining({
          midenDomain: 100,
          executor: TEST_EXECUTOR,
          handler: TEST_HANDLER,
          xReserve: TEST_EXECUTOR,
          usdc: '0x7777777777777777777777777777777777777777'
        })
      })
    );

    mockVault.signPerpsBurnerEvmOp.mockResolvedValueOnce({
      op: 'batch',
      digest: `0x${'aa'.repeat(32)}`,
      signature: '0xbb'
    });
    await Actions.perpsSignBurnerEvmOp(TEST_ACC_PUB, 0, req);
    expect(mockEnsureSdkWasmReady).toHaveBeenCalledTimes(1);
    expect(mockUsdcxRemoteRecipientFor).toHaveBeenCalledWith(TEST_ACC_PUB);
  });

  it('fails closed on withdrawTarget when xReserve or usdc is missing from executor chain config', async () => {
    const req: RelaySignRequest = {
      op: 'batch',
      chainId: 42161,
      calls: [{ to: '0x8888888888888888888888888888888888888888', value: '0', data: '0x01' }],
      batchNonce: '0',
      salt: `0x${'00'.repeat(32)}`,
      deadline: 9999999999
    };

    // Missing xReserve deposit config
    const noXReserve = makeSnapshot();
    noXReserve.config!.supportedEvmChains.ethereum!.bridges.usdcx!.deposit = undefined;
    mockSnapshot = noXReserve;
    mockVault.signPerpsBurnerEvmOp.mockResolvedValueOnce({
      op: 'batch',
      digest: `0x${'aa'.repeat(32)}`,
      signature: '0xbb'
    });
    await Actions.perpsSignBurnerEvmOp(TEST_ACC_HEX, 0, req);
    expect(mockVault.signPerpsBurnerEvmOp).toHaveBeenLastCalledWith(
      TEST_ACC_HEX,
      0,
      req,
      expect.objectContaining({ withdrawTarget: undefined })
    );

    // Missing executor chain USDC token address
    const noUsdc = makeSnapshot();
    noUsdc.config!.supportedEvmChains.ethereum!.bridges.usdcx!.tokens = {};
    mockSnapshot = noUsdc;
    mockVault.signPerpsBurnerEvmOp.mockResolvedValueOnce({
      op: 'batch',
      digest: `0x${'aa'.repeat(32)}`,
      signature: '0xbb'
    });
    await Actions.perpsSignBurnerEvmOp(TEST_ACC_HEX, 0, req);
    expect(mockVault.signPerpsBurnerEvmOp).toHaveBeenLastCalledWith(
      TEST_ACC_HEX,
      0,
      req,
      expect.objectContaining({ withdrawTarget: undefined })
    );
  });

  it('invokes registered lock listeners synchronously inside lockForResetInTurn without awaiting external promises', async () => {
    const syncSpy = jest.fn();
    let resolveUnawaited: (() => void) | undefined;
    let listenerSettled = false;
    const asyncSpy = jest.fn(
      () =>
        new Promise<void>(resolve => {
          resolveUnawaited = () => {
            listenerSettled = true;
            resolve();
          };
        })
    );
    const unsub1 = Actions.registerPerpsLockListener(syncSpy);
    const unsub2 = Actions.registerPerpsLockListener(asyncSpy);
    try {
      const outcome = await Promise.race([
        Actions.lockForResetInTurn().then(() => 'locked' as const),
        new Promise<'timed-out'>(resolve => setTimeout(() => resolve('timed-out'), 200))
      ]);
      expect(outcome).toBe('locked');
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(asyncSpy).toHaveBeenCalledTimes(1);
      expect(listenerSettled).toBe(false);
    } finally {
      resolveUnawaited?.();
      unsub1();
      unsub2();
    }
  });

  it('broadcasts accountsUpdated when a Vault Perps call backfills HD EVM metadata, even if a later Vault step fails', async () => {
    const accountsUpdatedMock = jest.mocked(accountsUpdated);
    const backfilledUpdate = {
      accounts: [{ publicKey: TEST_ACC_PUB, evmAddress: TEST_BURNER_ADDR, hdIndex: 0 }],
      currentAccount: { publicKey: TEST_ACC_PUB, evmAddress: TEST_BURNER_ADDR, hdIndex: 0 }
    };
    const burner: PerpsBurnerMetadata = { index: 0, address: TEST_BURNER_ADDR, alias: 'Main', createdAt: 1 };

    mockVault.listPerpsBurners.mockResolvedValueOnce([burner]);
    mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(backfilledUpdate);

    await Actions.perpsListBurners(TEST_ACC_PUB);
    expect(accountsUpdatedMock).toHaveBeenCalledTimes(1);
    expect(accountsUpdatedMock).toHaveBeenCalledWith(backfilledUpdate);

    const perpsVaultCalls: Array<() => Promise<unknown>> = [
      () => {
        mockVault.createPerpsBurner.mockResolvedValueOnce(burner);
        return Actions.perpsCreateBurner(TEST_ACC_PUB, 'Alt');
      },
      () => {
        mockVault.renamePerpsBurner.mockResolvedValueOnce([burner]);
        return Actions.perpsRenameBurner(TEST_ACC_PUB, 0, 'Renamed');
      },
      () => {
        mockVault.restorePerpsBurners.mockResolvedValueOnce([burner]);
        return Actions.perpsRestoreBurners(TEST_ACC_PUB, [{ index: 0, activatedOnHyperCore: true }]);
      },
      () => {
        mockVault.previewPerpsBurnerAddresses.mockResolvedValueOnce([{ index: 0, address: TEST_BURNER_ADDR }]);
        return Actions.perpsPreviewBurnerAddresses(TEST_ACC_PUB, 0, 1);
      },
      () => {
        mockVault.ensurePerpsAgent.mockResolvedValueOnce({ agentAddress: TEST_AGENT_ADDR, alreadyApproved: false });
        return Actions.perpsEnsureAgent(TEST_ACC_PUB, 0);
      },
      () => {
        mockVault.markPerpsAgentApproved.mockResolvedValueOnce();
        return Actions.perpsMarkAgentApproved(TEST_ACC_PUB, 0, TEST_AGENT_ADDR);
      },
      () => {
        mockVault.signPerpsUserAction.mockResolvedValueOnce({
          signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
          time: 3
        });
        return Actions.perpsSignUserAction(TEST_ACC_PUB, 0, {
          type: 'withdraw3',
          destination: TEST_BURNER_ADDR,
          amount: '5',
          time: 3
        });
      },
      () => {
        mockVault.signPerpsBurnerEvmOp.mockResolvedValueOnce({
          op: 'authorization',
          authorization: {
            chainId: 42161,
            address: TEST_BURNER_ADDR,
            nonce: 0,
            r: `0x${'11'.repeat(32)}`,
            s: `0x${'22'.repeat(32)}`,
            yParity: 0
          }
        });
        return Actions.perpsSignBurnerEvmOp(TEST_ACC_HEX, 0, {
          op: 'authorization',
          chainId: 42161,
          nonce: 0
        });
      }
    ];

    for (const invoke of perpsVaultCalls) {
      accountsUpdatedMock.mockClear();
      mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(backfilledUpdate);
      await invoke();
      expect(accountsUpdatedMock).toHaveBeenCalledTimes(1);
      expect(accountsUpdatedMock).toHaveBeenCalledWith(backfilledUpdate);
    }

    accountsUpdatedMock.mockClear();
    mockVault.signPerpsL1Action.mockRejectedValueOnce(new Error('L1 signing failed'));
    mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(backfilledUpdate);

    await expect(
      Actions.perpsSignL1Action(TEST_ACC_PUB, 0, { type: 'usdClassTransfer', amount: '1', toPerp: true, nonce: 1 })
    ).rejects.toThrow('L1 signing failed');
    expect(accountsUpdatedMock).toHaveBeenCalledTimes(1);
    expect(accountsUpdatedMock).toHaveBeenCalledWith(backfilledUpdate);
  });

  it('suppresses accountsUpdated if the store locks or replaces the vault while a Perps call is in flight', async () => {
    const accountsUpdatedMock = jest.mocked(accountsUpdated);
    const staleUpdate = {
      accounts: [{ publicKey: TEST_ACC_PUB, evmAddress: TEST_BURNER_ADDR, hdIndex: 0 }],
      currentAccount: { publicKey: TEST_ACC_PUB, evmAddress: TEST_BURNER_ADDR, hdIndex: 0 }
    };
    const burner: PerpsBurnerMetadata = { index: 0, address: TEST_BURNER_ADDR, alias: 'Main', createdAt: 1 };

    let releaseLocked!: (value: PerpsBurnerMetadata[]) => void;
    mockVault.listPerpsBurners.mockReturnValueOnce(
      new Promise<PerpsBurnerMetadata[]>(resolve => {
        releaseLocked = resolve;
      })
    );
    mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(staleUpdate);

    const lockedPending = Actions.perpsListBurners(TEST_ACC_PUB);
    currentStoreVault = null;
    releaseLocked([burner]);
    await lockedPending;

    expect(mockVault.consumePerpsAccountsUpdate).toHaveBeenCalledTimes(1);
    expect(accountsUpdatedMock).not.toHaveBeenCalled();

    let rejectReplaced!: (reason?: unknown) => void;
    mockVault.listPerpsBurners.mockReturnValueOnce(
      new Promise<PerpsBurnerMetadata[]>((_, reject) => {
        rejectReplaced = reject;
      })
    );
    mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(staleUpdate);

    const replacedPending = Actions.perpsListBurners(TEST_ACC_PUB);
    currentStoreVault = { otherVault: true };
    rejectReplaced(new Error('vault call failed after re-unlock'));
    await expect(replacedPending).rejects.toThrow('vault call failed after re-unlock');

    expect(mockVault.consumePerpsAccountsUpdate).toHaveBeenCalledTimes(2);
    expect(accountsUpdatedMock).not.toHaveBeenCalled();
  });

  it('serializes withPerpsVault backfill accountsUpdated under getAccountsWriteQueue so concurrent account writes are preserved', async () => {
    const accountsUpdatedMock = jest.mocked(accountsUpdated);
    const burner: PerpsBurnerMetadata = { index: 0, address: TEST_BURNER_ADDR, alias: 'Main', createdAt: 1 };
    const staleBackfilledAcc: WalletAccount = {
      publicKey: TEST_ACC_PUB,
      name: 'Account 1',
      isPublic: true,
      type: WalletType.OnChain,
      hdIndex: 0,
      authScheme: 'ecdsa'
    };
    const concurrentAcc: WalletAccount = {
      ...staleBackfilledAcc,
      name: 'Renamed During Call',
      evmAddress: TEST_BURNER_ADDR
    };
    let storedAccounts: WalletAccount[] = [staleBackfilledAcc];
    let storedCurrent: WalletAccount = staleBackfilledAcc;

    let releaseBurners!: (value: PerpsBurnerMetadata[]) => void;
    let releaseQueueWrite!: () => void;
    mockVault.listPerpsBurners.mockReturnValueOnce(
      new Promise<PerpsBurnerMetadata[]>(resolve => {
        releaseBurners = resolve;
      })
    );
    mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce({
      accounts: [staleBackfilledAcc],
      currentAccount: staleBackfilledAcc
    });
    mockVault.fetchAccounts = jest.fn(async () => [...storedAccounts]);
    mockVault.getCurrentAccount = jest.fn(async () => storedCurrent);

    try {
      const pendingPerps = Actions.perpsListBurners(TEST_ACC_PUB);
      const concurrentWrite = getAccountsWriteQueue().add(async () => {
        await new Promise<void>(resolve => {
          releaseQueueWrite = resolve;
        });
        storedAccounts = [concurrentAcc];
        storedCurrent = concurrentAcc;
        accountsUpdated({ accounts: [concurrentAcc], currentAccount: concurrentAcc });
      });

      releaseBurners([burner]);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mockVault.fetchAccounts).not.toHaveBeenCalled();

      releaseQueueWrite();
      await Promise.all([concurrentWrite, pendingPerps]);

      expect(mockVault.fetchAccounts).toHaveBeenCalledTimes(1);
      expect(mockVault.getCurrentAccount).toHaveBeenCalledTimes(1);
      expect(accountsUpdatedMock).toHaveBeenLastCalledWith({
        accounts: [concurrentAcc],
        currentAccount: concurrentAcc
      });
    } finally {
      delete mockVault.fetchAccounts;
      delete mockVault.getCurrentAccount;
    }
  });

  it('suppresses queued and mid-await backfill accountsUpdated when the store locks or replaces the vault', async () => {
    const accountsUpdatedMock = jest.mocked(accountsUpdated);
    const burner: PerpsBurnerMetadata = { index: 0, address: TEST_BURNER_ADDR, alias: 'Main', createdAt: 1 };
    const staleAcc: WalletAccount = {
      publicKey: TEST_ACC_PUB,
      name: 'Account 1',
      isPublic: true,
      type: WalletType.OnChain,
      hdIndex: 0,
      authScheme: 'ecdsa'
    };
    const backfillUpdate = { accounts: [staleAcc], currentAccount: staleAcc };

    const scenarios: Array<{ label: string; nextVault: unknown }> = [
      { label: 'locked', nextVault: null },
      { label: 'replaced', nextVault: { otherVault: true } }
    ];

    try {
      for (const scenario of scenarios) {
        jest.clearAllMocks();
        currentStoreVault = mockVault;

        // 1. Store state changes while waiting in getAccountsWriteQueue().
        let releaseBlocker!: () => void;
        const blocker = getAccountsWriteQueue().add(
          () =>
            new Promise<void>(resolve => {
              releaseBlocker = resolve;
            })
        );
        mockVault.listPerpsBurners.mockResolvedValueOnce([burner]);
        mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(backfillUpdate);
        mockVault.fetchAccounts = jest.fn(async () => [staleAcc]);
        mockVault.getCurrentAccount = jest.fn(async () => staleAcc);

        const queuedCall = Actions.perpsListBurners(TEST_ACC_PUB);
        await new Promise(resolve => setTimeout(resolve, 0));
        currentStoreVault = scenario.nextVault;
        releaseBlocker();
        await Promise.all([blocker, queuedCall]);

        expect(mockVault.fetchAccounts).not.toHaveBeenCalled();
        expect(accountsUpdatedMock).not.toHaveBeenCalled();

        // 2. Store state changes mid-await during fetchAccounts().
        jest.clearAllMocks();
        currentStoreVault = mockVault;
        let releaseFetch!: (accounts: WalletAccount[]) => void;
        mockVault.listPerpsBurners.mockResolvedValueOnce([burner]);
        mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(backfillUpdate);
        mockVault.fetchAccounts = jest.fn(
          () =>
            new Promise<WalletAccount[]>(resolve => {
              releaseFetch = resolve;
            })
        );
        mockVault.getCurrentAccount = jest.fn(async () => staleAcc);

        const midAwaitCall = Actions.perpsListBurners(TEST_ACC_PUB);
        await new Promise(resolve => setTimeout(resolve, 0));
        currentStoreVault = scenario.nextVault;
        releaseFetch([staleAcc]);
        await midAwaitCall;

        expect(mockVault.fetchAccounts).toHaveBeenCalledTimes(1);
        expect(accountsUpdatedMock).not.toHaveBeenCalled();
      }
    } finally {
      delete mockVault.fetchAccounts;
      delete mockVault.getCurrentAccount;
    }
  });

  it('preserves fn(vault) resolution and original error when fetchAccounts fails in withPerpsVault finally', async () => {
    const accountsUpdatedMock = jest.mocked(accountsUpdated);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const burner: PerpsBurnerMetadata = { index: 0, address: TEST_BURNER_ADDR, alias: 'Main', createdAt: 1 };
    const staleAcc: WalletAccount = {
      publicKey: TEST_ACC_PUB,
      name: 'Account 1',
      isPublic: true,
      type: WalletType.OnChain,
      hdIndex: 0,
      authScheme: 'ecdsa'
    };
    const backfillUpdate = { accounts: [staleAcc], currentAccount: staleAcc };

    try {
      mockVault.listPerpsBurners.mockResolvedValueOnce([burner]);
      mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(backfillUpdate);
      mockVault.fetchAccounts = jest.fn(async () => {
        throw new Error('storage read failed');
      });
      mockVault.getCurrentAccount = jest.fn(async () => staleAcc);

      await expect(Actions.perpsListBurners(TEST_ACC_PUB)).resolves.toEqual([burner]);
      expect(accountsUpdatedMock).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);

      mockVault.signPerpsL1Action.mockRejectedValueOnce(new Error('original L1 rejection'));
      mockVault.consumePerpsAccountsUpdate.mockReturnValueOnce(backfillUpdate);
      mockVault.fetchAccounts = jest.fn(async () => {
        throw new Error('finally storage read failed');
      });

      await expect(
        Actions.perpsSignL1Action(TEST_ACC_PUB, 0, { type: 'usdClassTransfer', amount: '1', toPerp: true, nonce: 1 })
      ).rejects.toThrow('original L1 rejection');
      expect(accountsUpdatedMock).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
      delete mockVault.fetchAccounts;
      delete mockVault.getCurrentAccount;
    }
  });
});
