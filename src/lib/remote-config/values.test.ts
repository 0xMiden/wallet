import { TEST_EARN_VAULT_INFO } from 'lib/epoch/testing/bridge-config';

import type { DerivedBridgeConfig, DerivedChainConfig } from './derive';
import { _resetE2eOverridesForTest, setEarnCollateralFaucetOverride } from './e2e-overrides';
import { type BridgeConfigSnapshot, getBridgeConfigSnapshot } from './runtime';
import {
  DEFAULT_DEPOSIT_MODE_CONFIG,
  type DepositModeConfig,
  RELAY_L1_CHAIN_IDS,
  type BorrowMarketConfig,
  type BridgeConfig,
  type RelayChainConfig,
  type RelayConfig
} from './schema';
import { bridgeConfigBaseUrl, bridgeConfigUrl } from './source';
import {
  BridgeConfigUnavailableError,
  getAgglayerBridgeOut,
  getAgglayerDeposit,
  getAgglayerEvmNetworkId,
  getAgglayerIndexerUrl,
  getAgglayerL1Bridge,
  getAgglayerMidenBridge,
  getAgglayerRollupId,
  getBackupBaseUrl,
  isBurnerShieldEnabled,
  getDepositModeConfig,
  getEarnMarket,
  getEarnVaults,
  getEpochAllocatorUrl,
  getEpochPositionsUrl,
  getEvmChainId,
  getMidenUsdc,
  getRelayChain,
  getRelayConfig,
  getPerpsConfig,
  getPrivateSwapOrdersEnabled,
  selectPrivateSwapOrdersEnabled,
  selectPerpsConfig,
  selectPerpsRelayConfig,
  selectPredictionsConfig,
  selectPredictionsRelayConfig,
  selectBackupBaseUrl,
  selectBurnerShieldEnabled,
  selectDepositModeConfig,
  selectRelayChain,
  selectRelayConfig,
  selectBorrowMarket,
  selectBorrowMarkets,
  selectBorrowRelayChain,
  selectBorrowRelayConfig,
  selectOpenBorrowMarkets,
  selectEarnMarket,
  selectEarnVault,
  selectEarnVaultCatalog,
  selectEarnVaultLogoUrl,
  selectEpochAllocator,
  selectEpochAllocatorAccount,
  selectEpochDepositTokens,
  selectEarnVaults,
  selectBridgeInMaxBalanceUsd,
  selectEvmUsdc,
  hasMainnetLaunched,
  selectMainnetLaunchAt,
  selectMidenUsdc,
  selectMidenUsdcFaucetId,
  selectAgglayerDeliveryFaucets,
  selectAgglayerDepositTokens,
  selectAgglayerRecoveryConfig,
  selectAgglayerRegistryToken,
  selectNativeEthFaucet,
  selectNativeEthFaucets,
  selectNativeEthToken
} from './values';

jest.mock('./runtime', () => ({ getBridgeConfigSnapshot: jest.fn() }));

const ALLOCATOR_ACCOUNT = '0x7a1c2a3b4c5d6e7f80910a1b2c3d4e';

const CONFIG: BridgeConfig = {
  network: 'testnet',
  version: 1,
  'bridge-providers': {
    epoch: {
      allocatorUrl: 'https://testnet-dev.epochprotocol.xyz',
      positionsUrl: 'https://positions-testnet-dev.epochprotocol.xyz',
      outputs: { 'usdc-testnet-output': { faucetId: '0x537c15a622074e91188aa894456c52' } }
    },
    agglayer: { indexerUrl: 'https://miden-testnet-bridge.dev.eu-north-3.gateway.fm/api' },
    usdcx: {}
  },
  supportedEvmChains: {
    sepolia: {
      chainId: 11155111,
      bridges: {
        epoch: {
          depositEnabled: true,
          withdrawalEnabled: true,
          tokens: {
            USDC: { contractAddress: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69', outputs: ['usdc-testnet-output'] }
          }
        },
        agglayer: {
          depositEnabled: true,
          withdrawalEnabled: true,
          contractAddress: '0x1348947e282138d8f377b467f7d9c2eb0f335d1f',
          midenBridgeId: '0x3b66e20b5088f25133b69216484652'
        }
      }
    }
  },
  features: { earn: true, nearIntents: false },
  earn: {
    vaults: [
      {
        id: 'dummy-lending-sepolia-usdc',
        marketUid: 'dummy_lending:11155111:0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69',
        name: 'Dummy Lending USDC',
        protocol: 'dummy-lending',
        depositsEnabled: true
      }
    ]
  }
};
const ETH_FAUCET = '0x0b372f2735e33e91216d995bf29b91';
const SEPOLIA_READS: DerivedChainConfig = {
  agglayer: {
    rollupId: { state: 'ok', value: 86 },
    tokens: {
      state: 'ok',
      value: [
        {
          midenFaucetId: '0x36bb3163d7ef0ad102f35bf507c61e',
          originToken: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69',
          originNetwork: 0,
          scale: 10
        },
        {
          midenFaucetId: ETH_FAUCET,
          originToken: '0x0000000000000000000000000000000000000000',
          originNetwork: 0,
          scale: 10
        }
      ]
    },
    evmNetworkId: { state: 'ok', value: 0 },
    l1BridgeCode: { state: 'ok', value: true },
    depositTokens: { state: 'skipped' }
  },
  epoch: { tokens: { USDC: { state: 'ok', value: { symbol: 'USDC', decimals: 18 } } } }
};
const DERIVED: DerivedBridgeConfig = {
  network: 'testnet',
  version: 1,
  derivedAt: 1_800_000_000_000,
  chains: { 11155111: SEPOLIA_READS },
  agglayer: { indexer: { state: 'ok', value: true } },
  epoch: {
    market: {
      state: 'ok',
      value: {
        marketUid: 'DUMMY_LENDING:11155111:0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69',
        protocolHash: '0x7a2ccf6fa10307c054284131a341a8d8cbd10ec7d3cc469fbf369c40fd86d0f9',
        underlying: '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69',
        chainId: 11155111
      }
    },
    allocator: { state: 'ok', value: true },
    allocatorAccount: { state: 'ok', value: { accountId: ALLOCATOR_ACCOUNT } },
    midenUsdcFaucet: { state: 'ok', value: { symbol: 'USDC', decimals: 6 } },
    vaults: { state: 'ok', value: [TEST_EARN_VAULT_INFO] }
  }
};
const RECOVERY = {
  chainId: 11155111,
  contractAddress: '0x1348947e282138d8f377b467f7d9c2eb0f335d1f',
  midenBridgeId: '0x3b66e20b5088f25133b69216484652',
  depositEnabled: true,
  withdrawalEnabled: true,
  indexerUrl: 'https://miden-testnet-bridge.dev.eu-north-3.gateway.fm/api',
  rollupId: 86,
  evmNetworkId: 0,
  nativeEthFaucetId: ETH_FAUCET,
  nativeEthScale: 10
};
const ERROR = { state: 'error' as const, message: 'down' };

const snapshot = (
  config: BridgeConfig | null = CONFIG,
  derived: DerivedBridgeConfig | null = DERIVED
): BridgeConfigSnapshot => ({ network: 'testnet', status: 'ready', config, derived, lastFetch: null });
// Chain probes patch the Sepolia reads; the rest patch the providers'.
const withDerived = (patch: {
  agglayer?: Partial<DerivedChainConfig['agglayer']>;
  epoch?: Partial<DerivedBridgeConfig['epoch'] & DerivedChainConfig['epoch']>;
}) => {
  const { tokens, ...providers } = patch.epoch ?? {};
  return snapshot(CONFIG, {
    ...DERIVED,
    chains: {
      11155111: {
        agglayer: { ...SEPOLIA_READS.agglayer, ...patch.agglayer },
        epoch: { tokens: { ...SEPOLIA_READS.epoch.tokens, ...tokens } }
      }
    },
    epoch: { ...DERIVED.epoch, ...providers }
  });
};
const EMPTY = snapshot(null, null);

const savedE2e = process.env.MIDEN_E2E_TEST;
beforeEach(() => {
  delete process.env.MIDEN_E2E_TEST;
  _resetE2eOverridesForTest();
  jest.mocked(getBridgeConfigSnapshot).mockReset();
});
afterAll(() => {
  process.env.MIDEN_E2E_TEST = savedE2e;
});

describe('selectEpochAllocatorAccount', () => {
  it('gives the account that the derivation read from that allocator', () => {
    expect(selectEpochAllocatorAccount(snapshot())).toBe(ALLOCATOR_ACCOUNT);
  });

  it('gives no account while the read failed or no derivation is there', () => {
    expect(selectEpochAllocatorAccount(withDerived({ epoch: { allocatorAccount: ERROR } }))).toBeNull();
    expect(selectEpochAllocatorAccount(EMPTY)).toBeNull();
  });
});

describe('selectEpochAllocator', () => {
  const ALLOCATOR_URL = 'https://testnet-dev.epochprotocol.xyz';

  it('pairs the document allocator URL with the account the derivation read', () => {
    expect(selectEpochAllocator(snapshot())).toEqual({ allocatorUrl: ALLOCATOR_URL, accountId: ALLOCATOR_ACCOUNT });
  });

  it('pairs that URL with no account while the account read failed', () => {
    expect(selectEpochAllocator(withDerived({ epoch: { allocatorAccount: ERROR } }))).toEqual({
      allocatorUrl: ALLOCATOR_URL,
      accountId: null
    });
  });

  it('gives no pair while the snapshot names no allocator URL', () => {
    expect(selectEpochAllocator(EMPTY)).toBeNull();
  });

  it('reads the snapshot it is given when the realm snapshot is a different one', () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(EMPTY);
    expect(selectEpochAllocator(snapshot())).toEqual({ allocatorUrl: ALLOCATOR_URL, accountId: ALLOCATOR_ACCOUNT });
  });
});

describe('selectors', () => {
  it('select the testnet values, addresses checksummed as the Epoch intents carry them', () => {
    expect(selectMidenUsdc(snapshot())).toEqual({
      faucetId: '0x537c15a622074e91188aa894456c52',
      symbol: 'USDC',
      decimals: 6
    });
    expect(selectEvmUsdc(snapshot())).toEqual({
      address: '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69',
      symbol: 'USDC',
      decimals: 18,
      chainId: 11155111
    });
    expect(selectNativeEthFaucet(snapshot())).toBe(ETH_FAUCET);
    expect(selectNativeEthToken(snapshot())).toEqual({
      midenFaucetId: ETH_FAUCET,
      originToken: '0x0000000000000000000000000000000000000000',
      originNetwork: 0,
      scale: 10
    });
  });

  it('keeps the testnet Earn market uid, protocol hash and underlying the wallet compiled in before', () => {
    expect(selectEarnMarket(snapshot())).toEqual({
      marketUid: 'DUMMY_LENDING:11155111:0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69',
      protocolHash: '0x7a2ccf6fa10307c054284131a341a8d8cbd10ec7d3cc469fbf369c40fd86d0f9',
      underlying: '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69',
      chainId: 11155111
    });
  });

  it('select the Earn vault catalogue the derivation read', () => {
    expect(selectEarnVaultCatalog(snapshot())).toEqual([TEST_EARN_VAULT_INFO]);
    expect(selectEarnVaultCatalog(withDerived({ epoch: { vaults: { state: 'ok', value: [] } } }))).toEqual([]);
  });

  it('select nothing without an accepted document', () => {
    for (const select of [
      selectMidenUsdc,
      selectMidenUsdcFaucetId,
      selectEvmUsdc,
      selectEarnMarket,
      selectEarnVaultCatalog,
      selectNativeEthFaucet,
      selectNativeEthToken
    ]) {
      expect(select(EMPTY)).toBeNull();
    }
  });

  it('select nothing whose read did not succeed, but still name the configured faucet', () => {
    const failed = withDerived({ epoch: { midenUsdcFaucet: ERROR, tokens: { USDC: { state: 'absent' } } } });
    expect(selectEarnVaultCatalog(withDerived({ epoch: { vaults: ERROR } }))).toBeNull();
    expect(selectEarnVaultCatalog(withDerived({ epoch: { vaults: { state: 'skipped' } } }))).toBeNull();
    expect(selectMidenUsdc(failed)).toBeNull();
    expect(selectMidenUsdcFaucetId(failed)).toBe('0x537c15a622074e91188aa894456c52');
    expect(selectEvmUsdc(failed)).toBeNull();
    expect(selectNativeEthFaucet(withDerived({ agglayer: { tokens: ERROR } }))).toBeNull();
    expect(selectNativeEthToken(withDerived({ agglayer: { tokens: ERROR } }))).toBeNull();
  });

  it('offers a Fast deposit only of a token whose Miden faucet and its scale were read, while the route takes one', () => {
    const read = { symbol: 'USDC', decimals: 18, midenFaucetId: '0x537c15a622074e91188aa894456c52' };
    const scaled = withDerived({
      epoch: { tokens: { USDC: { state: 'ok', value: { ...read, midenSymbol: 'USDC', midenDecimals: 6 } } } }
    });
    expect(selectEpochDepositTokens(scaled, 11155111)).toEqual([
      expect.objectContaining({ key: 'USDC', midenFaucetId: read.midenFaucetId, midenSymbol: 'USDC', midenDecimals: 6 })
    ]);
    // The send side needs only the faucet id, so a token whose faucet could not be read is still a send's output.
    const unscaled = withDerived({ epoch: { tokens: { USDC: { state: 'ok', value: read } } } });
    expect(selectEpochDepositTokens(unscaled, 11155111)).toEqual([]);
    expect(selectEpochDepositTokens(scaled, 1)).toEqual([]);

    const closed: BridgeConfigSnapshot = JSON.parse(JSON.stringify(scaled));
    const route = closed.config?.supportedEvmChains.sepolia?.bridges.epoch;
    if (!route) throw new Error('The test route is missing');
    route.depositEnabled = false;
    expect(selectEpochDepositTokens(closed, 11155111)).toEqual([]);
  });

  it('finds no native-ETH faucet in a registry that lists none', () => {
    const tokens = SEPOLIA_READS.agglayer.tokens.state === 'ok' ? SEPOLIA_READS.agglayer.tokens.value : [];
    const withoutEth = tokens.filter(token => token.midenFaucetId !== ETH_FAUCET);
    const onOtherNetwork = tokens.map(token => ({ ...token, originNetwork: 7 }));
    expect(selectNativeEthFaucet(withDerived({ agglayer: { tokens: { state: 'ok', value: withoutEth } } }))).toBeNull();
    expect(
      selectNativeEthFaucet(withDerived({ agglayer: { tokens: { state: 'ok', value: onOtherNetwork } } }))
    ).toBeNull();
    expect(selectNativeEthToken(withDerived({ agglayer: { tokens: { state: 'ok', value: withoutEth } } }))).toBeNull();
  });

  it('read the collateral faucet through the output the Epoch USDC token declares', () => {
    const OTHER_FAUCET = '0x6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f';
    const declaring = (outputs: string[], declared: Record<string, { faucetId: string }>): BridgeConfig => ({
      ...CONFIG,
      'bridge-providers': {
        ...CONFIG['bridge-providers'],
        epoch: { ...CONFIG['bridge-providers'].epoch, outputs: declared }
      },
      supportedEvmChains: {
        sepolia: {
          chainId: 11155111,
          bridges: {
            epoch: {
              depositEnabled: true,
              withdrawalEnabled: true,
              tokens: { USDC: { contractAddress: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69', outputs } }
            }
          }
        }
      }
    });
    const other = declaring(['other-output'], { 'other-output': { faucetId: OTHER_FAUCET } });
    expect(selectMidenUsdcFaucetId(snapshot(other))).toBe(OTHER_FAUCET);
    expect(selectMidenUsdc(snapshot(other))?.faucetId).toBe(OTHER_FAUCET);
    const none = declaring([], CONFIG['bridge-providers'].epoch.outputs ?? {});
    expect(selectMidenUsdcFaucetId(snapshot(none))).toBeNull();
    expect(selectMidenUsdc(snapshot(none))).toBeNull();
  });

  it('prefer the E2E collateral faucet, and only in an E2E build', () => {
    process.env.MIDEN_E2E_TEST = 'true';
    setEarnCollateralFaucetOverride({ faucetId: '0xab000000000000ab00000000000001' });
    const injected = { faucetId: '0xab000000000000ab00000000000001', symbol: 'USDC', decimals: 6 };
    expect(selectMidenUsdc(EMPTY)).toEqual(injected);
    expect(selectMidenUsdcFaucetId(EMPTY)).toBe(injected.faucetId);
    delete process.env.MIDEN_E2E_TEST;
    expect(selectMidenUsdc(snapshot())?.faucetId).toBe('0x537c15a622074e91188aa894456c52');
  });

  it('selects the mainnet launch moment the document sets, and null while the countdown is off or absent', () => {
    const launchAt = Date.parse('2026-10-26T14:00:00Z');
    expect(selectMainnetLaunchAt(snapshot({ ...CONFIG, mainnetCountdown: { enabled: true, launchAt } }))).toBe(
      launchAt
    );
    expect(selectMainnetLaunchAt(snapshot({ ...CONFIG, mainnetCountdown: { enabled: false, launchAt } }))).toBeNull();
    expect(selectMainnetLaunchAt(snapshot({ ...CONFIG, mainnetCountdown: { enabled: true } }))).toBeNull();
    expect(selectMainnetLaunchAt(snapshot())).toBeNull();
    expect(selectMainnetLaunchAt(EMPTY)).toBeNull();
  });

  it('says mainnet has launched from the moment on, and never without one', () => {
    const launchAt = Date.parse('2026-10-26T14:00:00Z');
    const on = snapshot({ ...CONFIG, mainnetCountdown: { enabled: true, launchAt } });
    expect(hasMainnetLaunched(on, launchAt - 1)).toBe(false);
    expect(hasMainnetLaunched(on, launchAt)).toBe(true);
    expect(hasMainnetLaunched(snapshot({ ...CONFIG, mainnetCountdown: { enabled: false, launchAt } }), launchAt)).toBe(
      false
    );
    expect(hasMainnetLaunched(EMPTY, launchAt)).toBe(false);
  });

  it('selects the bridge-in balance ceiling the document sets, and null when it sets none', () => {
    expect(selectBridgeInMaxBalanceUsd(snapshot({ ...CONFIG, limits: { bridgeInMaxBalanceUsd: 1232.462 } }))).toBe(
      1232.462
    );
    expect(selectBridgeInMaxBalanceUsd(snapshot())).toBeNull();
    expect(selectBridgeInMaxBalanceUsd(EMPTY)).toBeNull();
  });
});

describe('the Earn vaults', () => {
  const [vault] = CONFIG.earn?.vaults ?? [];

  it("selects the document's list, and a vault by its market in any case", () => {
    expect(selectEarnVaults(snapshot())).toEqual([vault]);
    expect(selectEarnVault(snapshot(), 'DUMMY_LENDING:11155111:0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69')).toBe(
      vault
    );
    expect(selectEarnVault(snapshot(), 'AAVE_V3:11155111:0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69')).toBeNull();
  });

  it('selects no vault while no document is accepted, or while it lists none', () => {
    const { earn: _earn, ...unlisted } = CONFIG;
    expect(selectEarnVaults(EMPTY)).toEqual([]);
    expect(selectEarnVaults(snapshot({ ...unlisted, features: { earn: false, nearIntents: false } }))).toEqual([]);
  });

  it("reads this realm's list without throwing", () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(snapshot());
    expect(getEarnVaults()).toEqual([vault]);
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(EMPTY);
    expect(getEarnVaults()).toEqual([]);
  });
});

describe('the encrypted backup base URL', () => {
  const BACKUP_URL = 'https://wallet-api.example.workers.dev';
  const on = snapshot({
    ...CONFIG,
    features: { ...CONFIG.features, encryptedBackup: true },
    backup: { baseUrl: BACKUP_URL }
  });

  it("selects the document's URL while the switch is on", () => {
    expect(selectBackupBaseUrl(on)).toBe(BACKUP_URL);
  });

  it('selects null while no document is accepted, or while the switch is off or absent', () => {
    expect(selectBackupBaseUrl(EMPTY)).toBeNull();
    expect(selectBackupBaseUrl(snapshot())).toBeNull();
    expect(
      selectBackupBaseUrl(
        snapshot({
          ...CONFIG,
          features: { ...CONFIG.features, encryptedBackup: false },
          backup: { baseUrl: BACKUP_URL }
        })
      )
    ).toBeNull();
  });

  it("reads this realm's URL without throwing", () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(on);
    expect(getBackupBaseUrl()).toBe(BACKUP_URL);
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(EMPTY);
    expect(getBackupBaseUrl()).toBeNull();
  });
});

describe('private swap orders', () => {
  const ETA_URL = 'https://api.forkchoice.xyz';
  const withSolver = (etaUrl: string | undefined) =>
    snapshot({ ...CONFIG, swap: etaUrl === undefined ? {} : { etaUrl } });

  it('are on while the document names the solver', () => {
    expect(selectPrivateSwapOrdersEnabled(withSolver(ETA_URL))).toBe(true);
    expect(selectPrivateSwapOrdersEnabled(withSolver(undefined))).toBe(false);
    expect(selectPrivateSwapOrdersEnabled(EMPTY)).toBe(false);
  });

  it("reads this realm's snapshot without throwing", () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(withSolver(ETA_URL));
    expect(getPrivateSwapOrdersEnabled()).toBe(true);
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(EMPTY);
    expect(getPrivateSwapOrdersEnabled()).toBe(false);
  });
});

describe('the deposit-address relay', () => {
  const RELAY: RelayConfig = {
    baseUrl: 'https://relay.example.org',
    executor: '0x1111111111111111111111111111111111111111',
    calibur: {
      address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
      runtimeHash: `0x${'ab'.repeat(32)}`,
      domainName: 'Calibur',
      domainVersion: '1.0.0'
    },
    maxFee: { l1: 500_000, l2: 50_000 },
    feeRecipient: '0xfefefefefefefefefefefefefefefefefefefefe'
  };
  const SEPOLIA_RELAY: RelayChainConfig = {
    key: 'sepolia',
    chainId: 11155111,
    executor: RELAY.executor,
    calibur: RELAY.calibur,
    maxFeeMicroUsd: RELAY.maxFee.l1,
    feeRecipient: '0xfefefefefefefefefefefefefefefefefefefefe'
  };
  const RELAY_CONFIG: BridgeConfig = {
    ...CONFIG,
    supportedEvmChains: { ...CONFIG.supportedEvmChains, 'base-sepolia': { chainId: 84532, bridges: {} } },
    features: { ...CONFIG.features, relayDeposit: true },
    relay: RELAY
  };
  const on = snapshot(RELAY_CONFIG);

  it('selects the section while the switch is on', () => {
    expect(selectRelayConfig(on)).toEqual(RELAY);
    expect(selectRelayChain(on, 11155111)).toEqual(SEPOLIA_RELAY);
    expect(selectRelayChain(on, 11155111)?.feeRecipient).toBe('0xfefefefefefefefefefefefefefefefefefefefe');
  });

  it('applies the one set of values to every chain of supportedEvmChains, under its own key', () => {
    expect(selectRelayChain(on, 84532)).toEqual({
      ...SEPOLIA_RELAY,
      key: 'base-sepolia',
      chainId: 84532,
      maxFeeMicroUsd: RELAY.maxFee.l2
    });
  });

  it('gives the L1 fee limit to Ethereum and Sepolia, and the L2 fee limit to every other chain', () => {
    const chains = {
      ethereum: { chainId: 1, bridges: {} },
      sepolia: { chainId: 11155111, bridges: {} },
      base: { chainId: 8453, bridges: {} },
      polygon: { chainId: 137, bridges: {} }
    };
    const all = snapshot({ ...RELAY_CONFIG, supportedEvmChains: chains });
    expect([...RELAY_L1_CHAIN_IDS]).toEqual([1, 11155111]);
    expect([1, 11155111, 8453, 137].map(chainId => selectRelayChain(all, chainId)?.maxFeeMicroUsd)).toEqual([
      RELAY.maxFee.l1,
      RELAY.maxFee.l1,
      RELAY.maxFee.l2,
      RELAY.maxFee.l2
    ]);
  });

  it('leaves the fee recipient out of the chain view when the section has none', () => {
    const { feeRecipient: _feeRecipient, ...withoutRecipient } = RELAY;
    const noRecipient = snapshot({ ...RELAY_CONFIG, relay: withoutRecipient });
    expect(selectRelayChain(noRecipient, 11155111)).not.toHaveProperty('feeRecipient');
    expect(selectRelayChain(noRecipient, 11155111)?.executor).toBe(RELAY.executor);
  });

  it('selects null while no document is accepted, or while the switch is off or absent', () => {
    expect(selectRelayConfig(EMPTY)).toBeNull();
    expect(selectRelayConfig(snapshot())).toBeNull();
    const off = snapshot({ ...CONFIG, features: { ...CONFIG.features, relayDeposit: false }, relay: RELAY });
    expect(selectRelayConfig(off)).toBeNull();
    expect(selectRelayChain(off, 11155111)).toBeNull();
    expect(selectRelayChain(EMPTY, 11155111)).toBeNull();
  });

  it('selects no chain that the document does not list', () => {
    expect(selectRelayChain(on, 1)).toBeNull();
    expect(selectRelayChain(on, 999_999)).toBeNull();
  });

  it('selects null while the switch is on but the parsed config has no section', () => {
    const { relay: _relay, ...withoutSection } = RELAY_CONFIG;
    expect(selectRelayConfig(snapshot(withoutSection))).toBeNull();
    expect(selectRelayChain(snapshot(withoutSection), 11155111)).toBeNull();
  });

  it("reads this realm's section without throwing", () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(on);
    expect(getRelayConfig()).toEqual(RELAY);
    expect(getRelayChain(11155111)).toEqual(SEPOLIA_RELAY);
    expect(getRelayChain(1)).toBeNull();
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(EMPTY);
    expect(getRelayConfig()).toBeNull();
    expect(getRelayChain(11155111)).toBeNull();
  });
});

describe('the deposit mode config', () => {
  const DEPOSIT: DepositModeConfig = { defaultMode: 'deposit-address', userSelectable: true };
  const on = snapshot({ ...CONFIG, deposit: DEPOSIT });

  it("selects the document's section", () => {
    expect(selectDepositModeConfig(on)).toEqual(DEPOSIT);
  });

  it('selects the default while no document is accepted, or while the document has no section', () => {
    const fallback = { defaultMode: 'connect-wallet', userSelectable: false };
    expect(DEFAULT_DEPOSIT_MODE_CONFIG).toEqual(fallback);
    expect(selectDepositModeConfig(EMPTY)).toEqual(fallback);
    expect(selectDepositModeConfig(snapshot())).toEqual(fallback);
  });

  it("reads this realm's config without throwing", () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(on);
    expect(getDepositModeConfig()).toEqual(DEPOSIT);
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(EMPTY);
    expect(getDepositModeConfig()).toEqual(DEFAULT_DEPOSIT_MODE_CONFIG);
  });
});

describe('selectEarnVaultLogoUrl', () => {
  const [listed] = CONFIG.earn?.vaults ?? [];
  if (!listed) throw new Error('the test document lists no vault');
  const savedUrl = process.env.MIDEN_REMOTE_CONFIG_URL;
  afterEach(() => {
    if (savedUrl === undefined) delete process.env.MIDEN_REMOTE_CONFIG_URL;
    else process.env.MIDEN_REMOTE_CONFIG_URL = savedUrl;
  });

  it("resolves the logo against the base URL the network's document is fetched from", () => {
    // The document's own URL without its `/<network>.json`.
    const base = bridgeConfigUrl('testnet').replace(/\/testnet\.json$/, '');
    expect(selectEarnVaultLogoUrl(snapshot(), { ...listed, logo: 'icons/aave.svg' })).toBe(`${base}/icons/aave.svg`);
    expect(bridgeConfigBaseUrl('testnet')).toBe(base);
  });

  it('resolves against the served base in an E2E build', () => {
    process.env.MIDEN_E2E_TEST = 'true';
    process.env.MIDEN_REMOTE_CONFIG_URL = 'http://127.0.0.1:8550/config/';
    expect(selectEarnVaultLogoUrl(snapshot(), { ...listed, logo: 'icons/dummy-lending.png' })).toBe(
      'http://127.0.0.1:8550/config/icons/dummy-lending.png'
    );
  });

  it('gives null for a listing with no logo, or one that is not an icons/ path', () => {
    expect(selectEarnVaultLogoUrl(snapshot(), listed)).toBeNull();
    expect(selectEarnVaultLogoUrl(snapshot(), { ...listed, logo: 'https://evil.example/x.svg' })).toBeNull();
    expect(selectEarnVaultLogoUrl(snapshot(), { ...listed, logo: 'icons/../x.svg' })).toBeNull();
  });
});

describe('getters', () => {
  it.each([
    [getEpochAllocatorUrl, 'https://testnet-dev.epochprotocol.xyz'],
    [getEpochPositionsUrl, 'https://positions-testnet-dev.epochprotocol.xyz'],
    [getEvmChainId, 11155111],
    [getMidenUsdc, selectMidenUsdc(snapshot())],
    [getEarnMarket, selectEarnMarket(snapshot())],
    [getAgglayerMidenBridge, '0x3b66e20b5088f25133b69216484652'],
    [getAgglayerIndexerUrl, 'https://miden-testnet-bridge.dev.eu-north-3.gateway.fm/api'],
    [getAgglayerL1Bridge, '0x1348947e282138d8f377b467f7d9c2eb0f335d1f'],
    [getAgglayerRollupId, 86],
    [getAgglayerEvmNetworkId, 0],
    [getAgglayerBridgeOut, { midenBridge: '0x3b66e20b5088f25133b69216484652', evmNetworkId: 0, recovery: RECOVERY }],
    [getAgglayerDeposit, { l1Bridge: '0x1348947e282138d8f377b467f7d9c2eb0f335d1f', rollupId: 86 }]
  ])('%p returns the current value synchronously', (get, expected) => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(snapshot());
    const value = get();
    expect(value).not.toBeInstanceOf(Promise);
    expect(value).toEqual(expected);
  });

  it.each([
    getEpochAllocatorUrl,
    getEpochPositionsUrl,
    getEvmChainId,
    getMidenUsdc,
    getEarnMarket,
    getAgglayerMidenBridge,
    getAgglayerIndexerUrl,
    getAgglayerL1Bridge,
    getAgglayerRollupId,
    getAgglayerEvmNetworkId,
    getAgglayerBridgeOut,
    getAgglayerDeposit
  ])('%p throws while there is no accepted document', get => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(EMPTY);
    expect(() => get()).toThrow(BridgeConfigUnavailableError);
  });

  it('requires a complete recovery snapshot before a new bridge-out and only the rollup for a deposit', () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(withDerived({ agglayer: { rollupId: ERROR } }));
    // New bridge rows must save the rollup id so claims can continue after route removal.
    expect(() => getAgglayerBridgeOut()).toThrow(BridgeConfigUnavailableError);
    expect(() => getAgglayerDeposit()).toThrow('The bridge config has no usable Agglayer deposit values.');
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(withDerived({ agglayer: { evmNetworkId: ERROR } }));
    expect(() => getAgglayerBridgeOut()).toThrow(BridgeConfigUnavailableError);
    expect(getAgglayerDeposit()).toMatchObject({ rollupId: 86 });
  });

  it('read the rollup id and the L1 network id each from its own derived read', () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(withDerived({ agglayer: { rollupId: ERROR } }));
    expect(() => getAgglayerRollupId()).toThrow('The bridge config has no usable Agglayer rollup id.');
    expect(getAgglayerEvmNetworkId()).toBe(0);
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(withDerived({ agglayer: { evmNetworkId: ERROR } }));
    expect(() => getAgglayerEvmNetworkId()).toThrow('The bridge config has no usable Agglayer L1 network id.');
    expect(getAgglayerRollupId()).toBe(86);
  });

  it('read each AggLayer chain from its own reads, and the first listed one when no chain is given', () => {
    const sepolia = CONFIG.supportedEvmChains.sepolia;
    if (!sepolia) throw new Error('The test chain is missing');
    const ETH_ON_BASE = '0x0c372f2735e33e91216d995bf29b91';
    const base: DerivedChainConfig = {
      agglayer: {
        rollupId: { state: 'ok', value: 87 },
        tokens: {
          state: 'ok',
          value: [
            {
              midenFaucetId: ETH_ON_BASE,
              originToken: '0x0000000000000000000000000000000000000000',
              originNetwork: 0,
              scale: 9
            }
          ]
        },
        evmNetworkId: { state: 'ok', value: 6 },
        l1BridgeCode: { state: 'ok', value: true },
        depositTokens: { state: 'skipped' }
      },
      epoch: { tokens: {} }
    };
    const twoChains = snapshot(
      {
        ...CONFIG,
        supportedEvmChains: {
          sepolia,
          'base-sepolia': { chainId: 84532, bridges: { agglayer: sepolia.bridges.agglayer } }
        }
      },
      { ...DERIVED, chains: { 11155111: SEPOLIA_READS, 84532: base } }
    );
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(twoChains);
    expect(getAgglayerRollupId(84532)).toBe(87);
    expect(getAgglayerEvmNetworkId(84532)).toBe(6);
    expect(selectNativeEthFaucet(twoChains, 84532)).toBe(ETH_ON_BASE);
    expect(selectNativeEthToken(twoChains, 84532)?.scale).toBe(9);
    expect(getAgglayerRollupId()).toBe(86);
    expect(getAgglayerEvmNetworkId()).toBe(0);
    expect(selectNativeEthFaucet(twoChains)).toBe(ETH_FAUCET);
    expect(selectNativeEthFaucets(twoChains)).toEqual([ETH_FAUCET, ETH_ON_BASE]);
    expect(selectAgglayerRecoveryConfig(twoChains, 84532)).toMatchObject({
      chainId: 84532,
      rollupId: 87,
      evmNetworkId: 6,
      nativeEthFaucetId: ETH_ON_BASE,
      nativeEthScale: 9
    });
  });

  it('name the indexer only for a listed AggLayer chain', () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(snapshot());
    expect(getAgglayerIndexerUrl(11155111)).toBe('https://miden-testnet-bridge.dev.eu-north-3.gateway.fm/api');
    expect(() => getAgglayerIndexerUrl(84532)).toThrow(BridgeConfigUnavailableError);
    expect(() => getAgglayerRollupId(84532)).toThrow(BridgeConfigUnavailableError);
  });

  it('save no native-ETH faucet with a route whose registry names none', () => {
    const saved = selectAgglayerRecoveryConfig(withDerived({ agglayer: { tokens: { state: 'ok', value: [] } } }));
    expect(saved).toMatchObject({ chainId: 11155111, rollupId: 86, evmNetworkId: 0 });
    expect(saved).not.toHaveProperty('nativeEthFaucetId');
    expect(saved).not.toHaveProperty('nativeEthScale');
  });

  it('select the verified deposit tokens, nothing for a skipped or absent read, and null for a failed one', () => {
    const usdc = {
      symbol: 'USDC',
      contractAddress: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69' as const,
      decimals: 18,
      midenFaucetId: '0x36bb3163d7ef0ad102f35bf507c61e',
      scale: 10
    };
    expect(
      selectAgglayerDepositTokens(withDerived({ agglayer: { depositTokens: { state: 'ok', value: [usdc] } } }))
    ).toEqual([usdc]);
    expect(selectAgglayerDepositTokens(snapshot())).toEqual([]);
    expect(selectAgglayerDepositTokens(withDerived({ agglayer: { depositTokens: { state: 'absent' } } }))).toEqual([]);
    expect(selectAgglayerDepositTokens(withDerived({ agglayer: { depositTokens: ERROR } }))).toBeNull();
    expect(selectAgglayerDepositTokens(EMPTY)).toBeNull();
  });

  it('find a registered token by its origin address on the chain network, and every delivery faucet', () => {
    expect(
      selectAgglayerRegistryToken(snapshot(), '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69', 11155111)
    ).toMatchObject({
      midenFaucetId: '0x36bb3163d7ef0ad102f35bf507c61e',
      originNetwork: 0
    });
    expect(selectAgglayerRegistryToken(snapshot(), '0x21472df1b5d2b673f6444b41258c6460294a2c06', 11155111)).toBeNull();
    expect(
      selectAgglayerRegistryToken(
        withDerived({ agglayer: { tokens: ERROR } }),
        '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69'
      )
    ).toBeNull();
    const faucets = selectAgglayerDeliveryFaucets(snapshot());
    expect(faucets).toContain(ETH_FAUCET);
    expect(faucets).toContain('0x36bb3163d7ef0ad102f35bf507c61e');
    expect(new Set(faucets).size).toBe(faucets.length);
    expect(selectAgglayerDeliveryFaucets(withDerived({ agglayer: { tokens: ERROR } }))).toEqual([]);
  });

  // The same address registered from another network is another bridged token: with no known network the lookup
  // names none, and a saved deposit network picks its own entry whatever the chain's read says.
  it('find a registered token only on a known origin network', () => {
    const USDC: `0x${string}` = '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69';
    const registry = SEPOLIA_READS.agglayer.tokens.state === 'ok' ? SEPOLIA_READS.agglayer.tokens.value : [];
    const elsewhere = {
      midenFaucetId: '0xaef9b3cd67458ad14510d371c65a58',
      originToken: USDC,
      originNetwork: 3,
      scale: 10
    };
    const unread = withDerived({
      agglayer: { tokens: { state: 'ok', value: [elsewhere, ...registry] }, evmNetworkId: ERROR }
    });
    expect(selectAgglayerRegistryToken(unread, USDC, 11155111)).toBeNull();
    expect(selectAgglayerRegistryToken(unread, USDC, 11155111, 0)).toMatchObject({
      midenFaucetId: '0x36bb3163d7ef0ad102f35bf507c61e'
    });
    expect(selectAgglayerRegistryToken(unread, USDC, 11155111, 3)).toMatchObject({
      midenFaucetId: elsewhere.midenFaucetId
    });
  });

  it('reads Perps config and selects CCTP relay bypassing features.relayDeposit', () => {
    const perpsRelay: RelayConfig = {
      baseUrl: 'https://perps-relay.example',
      executor: '0x4444444444444444444444444444444444444444',
      calibur: {
        address: '0x5555555555555555555555555555555555555555',
        runtimeHash: `0x${'bb'.repeat(32)}`,
        domainName: 'Calibur',
        domainVersion: '1'
      },
      maxFee: { l1: 5_000_000, l2: 500_000 }
    };
    const baseSnap = snapshot();
    if (!baseSnap.config) throw new Error('missing base config');
    const base: BridgeConfigSnapshot = {
      ...baseSnap,
      config: {
        ...baseSnap.config,
        features: { ...baseSnap.config.features, relayDeposit: false, perps: false },
        perps: {
          apiUrl: 'https://api.hyperliquid.xyz',
          wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
          isTestnet: false,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 0,
          maxLeverage: 40,
          termsVersion: '2026-12-07',
          funding: {
            cctp: {
              chainId: 42161,
              usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
              tokenMessengerWithFees: '0x1111111111111111111111111111111111111111',
              cctpForwarder: '0x2222222222222222222222222222222222222222',
              bridge2: '0x3333333333333333333333333333333333333333',
              hyperEvmDomain: 19,
              relay: perpsRelay
            }
          }
        }
      }
    };
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(baseSnap);
    expect(selectPerpsConfig(base)?.apiUrl).toBe('https://api.hyperliquid.xyz');
    expect(selectRelayConfig(base)).toBeNull();
    expect(selectPerpsRelayConfig(base)).toEqual(perpsRelay);
    expect(() => getPerpsConfig()).toThrow(BridgeConfigUnavailableError);
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(base);
    expect(getPerpsConfig().apiUrl).toBe('https://api.hyperliquid.xyz');
  });

  it('reads Predictions config and selects CCTP relay bypassing features.relayDeposit', () => {
    const predictionsRelay: RelayConfig = {
      baseUrl: 'https://predictions-relay.example',
      executor: '0x4444444444444444444444444444444444444444',
      calibur: {
        address: '0x5555555555555555555555555555555555555555',
        runtimeHash: `0x${'cc'.repeat(32)}`,
        domainName: 'Calibur',
        domainVersion: '1'
      },
      maxFee: { l1: 5_000_000, l2: 500_000 }
    };
    const baseSnap = snapshot();
    if (!baseSnap.config) throw new Error('missing base config');
    const cctpFunding = {
      chainId: 42161,
      usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' as const,
      tokenMessengerWithFees: '0x1111111111111111111111111111111111111111' as const,
      cctpForwarder: '0x2222222222222222222222222222222222222222' as const,
      bridge2: '0x3333333333333333333333333333333333333333' as const,
      hyperEvmDomain: 19
    };
    const predictionsConfig = {
      venue: 'hyperliquid-hip4' as const,
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      isTestnet: false,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      minOrderNotionalUsd: 10,
      termsVersion: '2026-12-08',
      funding: {
        cctp: {
          ...cctpFunding,
          relay: predictionsRelay
        }
      }
    };
    const base: BridgeConfigSnapshot = {
      ...baseSnap,
      config: {
        ...baseSnap.config,
        features: { ...baseSnap.config.features, relayDeposit: false, predictions: false },
        predictions: predictionsConfig
      }
    };
    expect(selectPredictionsConfig(base)?.apiUrl).toBe('https://api.hyperliquid.xyz');
    expect(selectRelayConfig(base)).toBeNull();
    expect(selectPredictionsRelayConfig(base)).toEqual(predictionsRelay);
    const fallbackRelay: RelayConfig = { ...predictionsRelay, baseUrl: 'https://fallback-relay.example' };
    const withTopLevelRelay: BridgeConfigSnapshot = {
      ...baseSnap,
      config: {
        ...baseSnap.config,
        features: { ...baseSnap.config.features, relayDeposit: false, predictions: false },
        relay: fallbackRelay,
        predictions: {
          ...predictionsConfig,
          funding: { cctp: cctpFunding }
        }
      }
    };
    expect(selectPredictionsRelayConfig(withTopLevelRelay)).toEqual(fallbackRelay);
    expect(selectPredictionsRelayConfig(EMPTY)).toBeNull();
  });
});

describe('the Borrow markets', () => {
  const MARKET: BorrowMarketConfig = {
    id: 'aave-sepolia-eth',
    name: 'Aave V3',
    protocol: 'aave-v3',
    chainId: 11155111,
    pool: '0x1111111111111111111111111111111111111111',
    collateral: { symbol: 'ETH', contractAddress: '0x2222222222222222222222222222222222222222' },
    loan: { symbol: 'USDC', contractAddress: '0x3333333333333333333333333333333333333333' },
    swapRouter: '0x4444444444444444444444444444444444444444',
    borrowEnabled: true
  };
  const CLOSED: BorrowMarketConfig = { ...MARKET, id: 'closed', borrowEnabled: false };
  // The document lists the chain, but it has no Epoch route.
  const NO_ROUTE: BorrowMarketConfig = { ...MARKET, id: 'no-route', chainId: 84532 };
  const MARKETS = [MARKET, CLOSED, NO_ROUTE];
  const borrowConfig = (features: Partial<BridgeConfig['features']> = {}): BridgeConfig => ({
    ...CONFIG,
    supportedEvmChains: { ...CONFIG.supportedEvmChains, 'base-sepolia': { chainId: 84532, bridges: {} } },
    features: { ...CONFIG.features, borrow: true, relayDeposit: true, ...features },
    borrow: { markets: MARKETS },
    relay: {
      baseUrl: 'https://relay.test',
      executor: '0x5555555555555555555555555555555555555555',
      calibur: {
        address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
        runtimeHash: `0x${'ab'.repeat(32)}`,
        domainName: 'Calibur',
        domainVersion: '1.0.0'
      },
      maxFee: { l1: 500_000, l2: 50_000 }
    }
  });
  const openIds = (s: BridgeConfigSnapshot) => selectOpenBorrowMarkets(s).map(market => market.id);

  it('lists each market for an open loan, also while the switch is off', () => {
    expect(selectBorrowMarkets(snapshot(borrowConfig()))).toEqual(MARKETS);
    expect(selectBorrowMarkets(snapshot(borrowConfig({ borrow: false, relayDeposit: false })))).toEqual(MARKETS);
    expect(selectBorrowMarkets(snapshot())).toEqual([]);
    expect(selectBorrowMarkets(EMPTY)).toEqual([]);
  });

  it('finds a market by its id, also one that takes no new loan', () => {
    const off = snapshot(borrowConfig({ borrow: false }));
    expect(selectBorrowMarket(off, 'closed')).toEqual(CLOSED);
    expect(selectBorrowMarket(off, 'unknown')).toBeNull();
    expect(selectBorrowMarket(EMPTY, 'closed')).toBeNull();
  });

  it('opens a market only with its own switch and a Fast route out of Miden on its chain', () => {
    expect(openIds(snapshot(borrowConfig()))).toEqual(['aave-sepolia-eth']);
  });

  it('opens no market while a part that a new loan needs is off', () => {
    expect(openIds(snapshot(borrowConfig({ borrow: false })))).toEqual([]);
    expect(openIds(snapshot(borrowConfig({ borrow: undefined })))).toEqual([]);
    expect(openIds(snapshot(borrowConfig({ relayDeposit: false })))).toEqual([]);
    expect(openIds(snapshot(borrowConfig({ fastBridge: false })))).toEqual([]);
    expect(openIds(snapshot(borrowConfig(), { ...DERIVED, epoch: { ...DERIVED.epoch, allocator: ERROR } }))).toEqual(
      []
    );
    expect(openIds(EMPTY)).toEqual([]);
  });

  describe('the relay of the loans', () => {
    const EXECUTOR = '0x6666666666666666666666666666666666666666';
    // As the parser gives it: with the deposit switch off, the document has no deposit relay.
    const ownRelay = (features: Partial<BridgeConfig['features']> = {}): BridgeConfigSnapshot => {
      const { relay, ...config } = borrowConfig({ relayDeposit: false, ...features });
      if (relay === undefined) throw new Error('the test config has no relay');
      return snapshot({ ...config, borrow: { markets: MARKETS, relay: { ...relay, executor: EXECUTOR } } });
    };

    it('is its own relay, also with both switches off', () => {
      const off = ownRelay({ borrow: false });
      expect(selectRelayChain(off, 11155111)).toBeNull();
      expect(selectBorrowRelayConfig(off)).toMatchObject({ executor: EXECUTOR, baseUrl: 'https://relay.test' });
      // Sepolia has the L1 fee limit, and the other chains have the L2 one.
      expect(selectBorrowRelayChain(off, 11155111)).toMatchObject({
        key: 'sepolia',
        executor: EXECUTOR,
        maxFeeMicroUsd: 500_000
      });
      expect(selectBorrowRelayChain(off, 84532)).toMatchObject({ key: 'base-sepolia', maxFeeMicroUsd: 50_000 });
      expect(selectBorrowRelayChain(off, 1)).toBeNull();
    });

    it('goes before the deposit relay', () => {
      const config = borrowConfig();
      if (config.relay === undefined) throw new Error('the test config has no relay');
      const both = snapshot({
        ...config,
        borrow: { markets: MARKETS, relay: { ...config.relay, executor: EXECUTOR } }
      });
      expect(selectBorrowRelayChain(both, 11155111)?.executor).toBe(EXECUTOR);
      expect(selectRelayChain(both, 11155111)?.executor).toBe(config.relay.executor);
    });

    it('is the deposit relay when the section names none', () => {
      const on = snapshot(borrowConfig());
      const off = snapshot(borrowConfig({ relayDeposit: false }));
      expect(selectBorrowRelayConfig(on)).toEqual(selectRelayConfig(on));
      expect(selectBorrowRelayChain(on, 11155111)).toEqual(selectRelayChain(on, 11155111));
      expect(selectBorrowRelayChain(off, 11155111)).toBeNull();
      expect(selectBorrowRelayConfig(EMPTY)).toBeNull();
    });

    it('opens a new loan with the deposit switch off only while Borrow is on', () => {
      expect(openIds(ownRelay())).toEqual(['aave-sepolia-eth']);
      expect(openIds(ownRelay({ borrow: false }))).toEqual([]);
    });
  });

  it('opens no market where a place rule blocks Earn, or before the rule is known', () => {
    const on = snapshot(borrowConfig());
    const allowed = { wallet: true, earn: true, swap: true, perps: true, predictions: true };
    const decided = (earn: boolean): BridgeConfigSnapshot => ({
      ...on,
      geo: { state: 'ready', network: 'testnet', version: 1, allowed: { ...allowed, earn } }
    });
    expect(openIds(decided(true))).toEqual(['aave-sepolia-eth']);
    expect(openIds(decided(false))).toEqual([]);
    expect(openIds({ ...on, geo: { state: 'loading' } })).toEqual([]);
    expect(openIds({ ...on, geo: { state: 'failed' } })).toEqual([]);
    expect(selectBorrowMarkets(decided(false))).toEqual(MARKETS);
  });
});

describe('selectBurnerShieldEnabled and isBurnerShieldEnabled', () => {
  const off = snapshot({ ...CONFIG, features: { ...CONFIG.features, burnerShield: false } });
  const on = snapshot({ ...CONFIG, features: { ...CONFIG.features, burnerShield: true } });
  const loading: BridgeConfigSnapshot = { ...on, status: 'loading' };

  it('fails closed unless status is ready and features.burnerShield is explicitly true', () => {
    expect(selectBurnerShieldEnabled(loading)).toBe(false);
    expect(selectBurnerShieldEnabled(EMPTY)).toBe(false);
    expect(selectBurnerShieldEnabled(snapshot())).toBe(false);
    expect(selectBurnerShieldEnabled(off)).toBe(false);
    expect(selectBurnerShieldEnabled(on)).toBe(true);
  });

  it('reflects the runtime snapshot without throwing while loading', () => {
    const mocked = jest.mocked(getBridgeConfigSnapshot);
    mocked.mockReturnValue(loading);
    expect(isBurnerShieldEnabled()).toBe(false);
    mocked.mockReturnValue(off);
    expect(isBurnerShieldEnabled()).toBe(false);
    mocked.mockReturnValue(on);
    expect(isBurnerShieldEnabled()).toBe(true);
  });
});
