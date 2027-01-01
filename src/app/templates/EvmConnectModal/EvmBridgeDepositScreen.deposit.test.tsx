import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Dexie from 'dexie';

import type { FundFlowTelemetry, ReportDeposit } from 'app/hooks/useFundTelemetry';
import type { Erc20Holding } from 'lib/agglayer/token-holdings';
import { readCompactLockState } from 'lib/epoch/bridge-in-lock-scan';
import { cancelLockWithdrawal } from 'lib/epoch/bridge-in-recovery';
import {
  publishMockBridgeSnapshot,
  TEST_BRIDGE_CONFIG,
  TEST_BRIDGE_CONFIG_SNAPSHOT,
  TEST_EVM_CHAIN_ID,
  TEST_EVM_USDC,
  TEST_MIDEN_USDC_FAUCET
} from 'lib/epoch/testing/bridge-config';
import { initiateBridgedReceiveTransaction, updateBridgedReceivePhase } from 'lib/miden/activity';
import { ITransactionStatus, type ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import type { TokenPriceInfo, TokenPrices } from 'lib/prices';
import { USD_QUOTE_MAX_AGE_MS } from 'lib/prices/amount';
import type { BridgeFeature, FeatureAvailability } from 'lib/remote-config/availability';
import type { BridgeToken } from 'lib/remote-config/derive';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { AgglayerDepositToken, EpochDepositToken } from 'lib/remote-config/values';
import { bridgeReceiveLibraryError } from 'lib/telemetry/bridge-receive-failure';
import { quoteExecutorBurn } from 'lib/usdcx/executor';
import { NativeReown, NativeSessionChainNotApprovedError, prepareNativeSessionChain } from 'lib/walletconnect/native';
import { EvmTransactionRevertedError, readEvmErc20Allowance, waitForEvmReceipt } from 'lib/walletconnect/receipt';

import { legacyBridgeReceiveFixture } from './bridge-receive-test-fixture';
import type { DepositToken } from './deposit-token';
import { EvmBridgeDepositScreen } from './EvmBridgeDepositScreen';

let restoreTrackingLookup: () => void = () => undefined;
beforeEach(() => {
  const get = Repo.transactions.get.bind(Repo.transactions);
  const lookup = jest.spyOn(Repo.transactions, 'get').mockImplementation(key => {
    const args = jest.mocked(initiateBridgedReceiveTransaction).mock.calls.at(-1)?.[0];
    if (typeof key === 'string' && key === 'bridge-tx' && args)
      return Dexie.Promise.resolve(legacyBridgeReceiveFixture(args, key));
    return get(key);
  });
  restoreTrackingLookup = () => lookup.mockRestore();
});
afterEach(() => restoreTrackingLookup());
jest.mock('lib/epoch/bridge-in-lock-scan', () => ({
  compactLockId: () => 42n,
  readCompactLockConfig: jest.fn().mockResolvedValue({
    allocator: '0x0000000000000000000000000000000000000003',
    resetPeriod: 2,
    scope: 0
  }),
  readCompactLockState: jest.fn().mockResolvedValue({ withdrawal: { status: 'Disabled' } })
}));
jest.mock('lib/epoch/bridge-in-recovery', () => ({
  LockedDepositError: class extends Error {},
  isRelaySponsor: () => false,
  cancelLockWithdrawal: jest.fn().mockResolvedValue(undefined)
}));

const mockStateSetterProbe = {
  recording: false,
  armed: false,
  preUnmountCalls: 0,
  postUnmountCalls: [] as unknown[]
};
jest.mock('react', () => {
  const actual = jest.requireActual<typeof import('react')>('react');
  const wrappedSetters = new WeakMap<
    React.Dispatch<React.SetStateAction<unknown>>,
    React.Dispatch<React.SetStateAction<unknown>>
  >();
  return {
    ...actual,
    useState: (...args: unknown[]) => {
      const [state, setState] = args.length > 0 ? actual.useState<unknown>(args[0]) : actual.useState<unknown>();
      let wrapped = wrappedSetters.get(setState);
      if (!wrapped) {
        wrapped = value => {
          if (mockStateSetterProbe.recording) {
            if (mockStateSetterProbe.armed) {
              mockStateSetterProbe.postUnmountCalls.push(value);
            } else {
              mockStateSetterProbe.preUnmountCalls += 1;
            }
          }
          return setState(value);
        };
        wrappedSetters.set(setState, wrapped);
      }
      return [state, wrapped];
    }
  };
});

let mockBalanceEncodingFailure = false;
jest.mock('viem', () => {
  const actual = jest.requireActual<typeof import('viem')>('viem');
  return {
    ...actual,
    encodeFunctionData: (parameters: Parameters<typeof actual.encodeFunctionData>[0]) => {
      if (mockBalanceEncodingFailure) throw new Error('synthetic balance encoding failure');
      return actual.encodeFunctionData(parameters);
    }
  };
});

// Covers the deposit submission (the tap that turns a quoted/valid amount into a
// tracked bridge transfer, and the reporter the hosting page wraps it with) and
// the network banner the shell renders over the committing steps. Every
// collaborator beyond the step components is stubbed - this suite is not a test
// of the bridge itself.

// The key, then any values it names, so a case can read which balance, token and network a message was given.
// This suite exercises the retained legacy Epoch engine and its in-flight submission guards.
// New deposit UI seeds Circle USDC instead and rejects selecting the retired test token.
jest.mock('./useDepositToken', () => ({
  useDepositToken: (onChange: () => void) =>
    jest.requireActual<typeof import('./useDepositToken')>('./useDepositToken').useDepositToken(onChange, 'USDC')
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key)
  })
}));

// The web wallet's provider, connected unless a case takes it away.
let mockWebProviderConnected = true;
jest.mock('@reown/appkit/react', () => ({
  useAppKitProvider: () => ({ walletProvider: mockWebProviderConnected ? { request: jest.fn() } : undefined })
}));

const mockMutateAsync = jest.fn();
const mockSwitchChainAsync = jest.fn().mockResolvedValue(undefined);
jest.mock('wagmi', () => ({
  useSwitchChain: () => ({ switchChainAsync: mockSwitchChainAsync }),
  useWriteContract: () => ({ mutateAsync: mockMutateAsync })
}));

// The Fast USDC pair and the Slow route's L1 bridge come from the bridge config. As in the runtime, every publish is
// a new snapshot object, and as the real selectors do, the ones below build new objects from it on every call.
interface MockConfigFields {
  chainId: number;
  allocatorUrl: string;
  evmUsdc: string;
  midenUsdcFaucet: string;
}
function mockConfigFor({ chainId, allocatorUrl, evmUsdc, midenUsdcFaucet }: MockConfigFields) {
  return {
    'bridge-providers': { epoch: { allocatorUrl, outputs: { 'usdc-testnet-output': { faucetId: midenUsdcFaucet } } } },
    supportedEvmChains: { source: { chainId, bridges: { epoch: { tokens: { USDC: { contractAddress: evmUsdc } } } } } }
  };
}
interface MockSnapshot {
  status: 'loading' | 'ready';
  config: ReturnType<typeof mockConfigFor> | null;
  lastFetch: { at: number; ok: boolean } | null;
}
function updateMockConfig(config: ReturnType<typeof mockConfigFor>, fields: Partial<MockConfigFields>) {
  return mockConfigFor({
    chainId: config.supportedEvmChains.source.chainId,
    allocatorUrl: config['bridge-providers'].epoch.allocatorUrl,
    evmUsdc: config.supportedEvmChains.source.bridges.epoch.tokens.USDC.contractAddress,
    midenUsdcFaucet: config['bridge-providers'].epoch.outputs['usdc-testnet-output'].faucetId,
    ...fields
  });
}
const READY_SNAPSHOT: MockSnapshot = {
  status: 'ready',
  config: mockConfigFor({
    chainId: 11155111,
    allocatorUrl: 'https://allocator.test',
    evmUsdc: '0x00000000000000000000000000000000000000c0',
    midenUsdcFaucet: '0x00000000000000000000000000e2e0'
  }),
  lastFetch: null
};
const TESTNET_SNAPSHOT: MockSnapshot = {
  status: 'ready',
  config: mockConfigFor({
    chainId: TEST_EVM_CHAIN_ID,
    allocatorUrl: 'https://allocator.test',
    evmUsdc: TEST_EVM_USDC.address,
    midenUsdcFaucet: TEST_MIDEN_USDC_FAUCET
  }),
  lastFetch: null
};
let mockSnapshot = READY_SNAPSHOT;
const mockSnapshotListeners = new Set<() => void>();
const publishSnapshot = (next: MockSnapshot) => {
  mockSnapshot = next;
  mockSnapshotListeners.forEach(listener => listener());
};
let mockAvailability: Partial<Record<BridgeFeature, FeatureAvailability>> = {};
const mockFeatureAvailability = jest.fn(
  (feature: BridgeFeature, _options?: { hold?: boolean }): FeatureAvailability =>
    mockAvailability[feature] ?? { state: 'available' }
);
jest.mock('lib/remote-config/use-feature-availability', () => {
  const { useSyncExternalStore } = jest.requireActual<typeof import('react')>('react');
  const subscribe = (listener: () => void) => {
    mockSnapshotListeners.add(listener);
    return () => {
      mockSnapshotListeners.delete(listener);
    };
  };
  return {
    useBridgeConfigSnapshot: () => useSyncExternalStore(subscribe, () => mockSnapshot),
    useFeatureAvailability: (feature: BridgeFeature, options?: { hold?: boolean }) =>
      mockFeatureAvailability(feature, options)
  };
});
// The suite's Miden account is no real address; the Slow route only needs its EVM form to exist.
// The native Reown signer encodes `bridgeAsset` itself, so the ABI carries that one entry.
jest.mock('lib/agglayer', () => ({
  AGGLAYER_BRIDGE_ABI: [
    {
      type: 'function',
      name: 'bridgeAsset',
      stateMutability: 'payable',
      inputs: [
        { name: 'destinationNetwork', type: 'uint32' },
        { name: 'destinationAddress', type: 'address' },
        { name: 'amount', type: 'uint256' },
        { name: 'token', type: 'address' },
        { name: 'forceUpdateGlobalExitRoot', type: 'bool' },
        { name: 'permitData', type: 'bytes' }
      ],
      outputs: []
    }
  ],
  AGGLAYER_BRIDGE_NOTE_SOURCE_SYMBOL: 'ETH',
  midenAddrToEvmAddr: () => '0x00000000000000000000000000000000000000a1'
}));
// The symbol the Sepolia token read gave the configured USDC.
let mockEvmUsdcSymbol = 'USDC';
// Null: the config names no AggLayer chain.
let mockAgglayerChainId: number | null = 11155111;
// The test network's token API, which offers the wallet's holdings: none unless a case sets one.
let mockTokenApiUrl: string | undefined;
// False: the source chain's Epoch route takes no deposit, so a token that chain does not offer has nowhere to move.
let mockEpochDepositsListed = true;
// The source chain's Epoch tokens, when a case lists other than its USDC.
let mockEpochTokens: EpochDepositToken[] | null = null;
afterEach(() => {
  mockEpochDepositsListed = true;
  mockEpochTokens = null;
});
let mockHeldErc20s: Erc20Holding[] = [];
let mockReadErc20Holdings: () => Promise<Erc20Holding[]> = async () => mockHeldErc20s;
jest.mock('lib/agglayer/token-holdings', () => ({ readErc20Holdings: () => mockReadErc20Holdings() }));
let mockLastCircleBalance: string | undefined;
let mockLastCircleBalanceValue: bigint | null | undefined;
let mockLastCircleLoading: boolean | undefined;
// The document's bridge-in ceiling: none unless a case sets one.
let mockBridgeInCapUsd: number | null = null;
// The ERC-20s the document lists for the AggLayer chain, as the derivation verified them.
let mockDepositTokens: AgglayerDepositToken[] = [];
let mockNativeEthToken: BridgeToken | null = null;
let mockNativeQuotePrice = false;
const ZERO_EVM_ADDRESS = '0x0000000000000000000000000000000000000000';
jest.mock('lib/remote-config/values', () => ({
  // These synthetic ETH fixtures do not describe a priced delivery faucet.
  selectNativeEthFaucet: () => undefined,
  selectNativeEthToken: () => mockNativeEthToken,
  selectAgglayerRecoveryConfig: () =>
    mockAgglayerChainId === null
      ? null
      : {
          chainId: mockAgglayerChainId,
          contractAddress: '0x00000000000000000000000000000000000000b2',
          midenBridgeId: '0x3b66e20b5088f25133b69216484652',
          indexerUrl: 'https://indexer.test',
          rollupId: 77,
          evmNetworkId: 0
        },
  selectAgglayerChain: () =>
    mockAgglayerChainId === null
      ? null
      : {
          chainId: mockAgglayerChainId,
          bridges: {
            agglayer: {
              contractAddress: '0x00000000000000000000000000000000000000b2',
              midenBridgeId: '0x3b66e20b5088f25133b69216484652',
              tokenApiUrl: mockTokenApiUrl
            }
          }
        },
  selectEvmUsdc: ({ config }: MockSnapshot) =>
    config
      ? {
          address: config.supportedEvmChains.source.bridges.epoch.tokens.USDC.contractAddress,
          symbol: mockEvmUsdcSymbol,
          decimals: 18,
          chainId: config.supportedEvmChains.source.chainId
        }
      : null,
  // The faucets that the token labels read: the Epoch USDC output (the one testnet names), and no swap token.
  selectMidenUsdcFaucetId: ({ config }: MockSnapshot) =>
    config ? config['bridge-providers'].epoch.outputs['usdc-testnet-output'].faucetId : null,
  selectSwapTokenFaucetId: () => null,
  selectMidenUsdc: ({ config }: MockSnapshot) =>
    config
      ? {
          faucetId: config['bridge-providers'].epoch.outputs['usdc-testnet-output'].faucetId,
          symbol: 'USDC',
          decimals: 6
        }
      : null,
  // The source chain's Epoch route takes its USDC, delivered into the testnet output faucet.
  selectEpochDepositTokens: ({ config }: MockSnapshot, chainId: number) =>
    mockEpochTokens ??
    (mockEpochDepositsListed && config && chainId === config.supportedEvmChains.source.chainId
      ? [
          {
            key: 'USDC',
            address: config.supportedEvmChains.source.bridges.epoch.tokens.USDC.contractAddress,
            chainId,
            symbol: mockEvmUsdcSymbol,
            decimals: 18,
            midenFaucetId: config['bridge-providers'].epoch.outputs['usdc-testnet-output'].faucetId,
            midenSymbol: 'USDC',
            midenDecimals: 6
          }
        ]
      : []),
  getAgglayerDeposit: () => ({ l1Bridge: '0x00000000000000000000000000000000000000b2', rollupId: 77 }),
  selectBridgeInMaxBalanceUsd: () => mockBridgeInCapUsd,
  // Unless a case lists one, the document lists no deposit token and the registry holds none: the picker offers ETH
  // and the USDC rows alone. Each call returns a new list, as the selector does for an absent read, to test that
  // balance updates stop.
  selectAgglayerDepositTokens: () => mockDepositTokens.map(token => ({ ...token })),
  selectAgglayerRegistryToken: () => null
}));
jest.mock('lib/prices/evm', () => {
  const actual = jest.requireActual<typeof import('lib/prices/evm')>('lib/prices/evm');
  return {
    ...actual,
    evmQuote: (...args: Parameters<typeof actual.evmQuote>) =>
      mockNativeQuotePrice && args[1] === 11155111 && args[2] === ZERO_EVM_ADDRESS
        ? mockTokenPrices.ETH
        : actual.evmQuote(...args)
  };
});
jest.mock('lib/usdcx/executor', () => ({
  ...jest.requireActual<typeof import('lib/usdcx/executor')>('lib/usdcx/executor'),
  quoteExecutorBurn: jest.fn().mockResolvedValue({ signedQuote: '0x01', feeTotalAmount: 1n })
}));
// The receiving account holds nothing, so a ceiling weighs the deposit alone.
jest.mock('lib/miden/front', () => ({
  ...jest.requireActual<typeof import('lib/miden/front')>('lib/miden/front'),
  useAllTokensBaseMetadata: () => ({}),
  useAllBalances: () => ({ data: [], isLoading: false })
}));

jest.mock('use-debounce', () => ({
  useDebounce: (value: unknown) => [value]
}));

const epochState = {
  status: 'idle',
  flow: null,
  quote: null,
  error: null,
  intent: null,
  compactWatchClosed: false,
  quoteEVMToMiden: jest.fn().mockResolvedValue(undefined),
  executeEVMToMiden: jest.fn(),
  poll: jest.fn(),
  reset: jest.fn()
};
const idleEpoch = { ...epochState };

jest.mock('lib/epoch', () => ({
  MIDEN_DESTINATION_CHAIN_ID: 1,
  // The real conversion: `fastReady` holds only while the quote's `minTokenOut` is what the typed
  // amount asks for, and the screen aborts a requote on an undefined result. Unused on the Slow
  // route, which needs no quote.
  evmToMidenMinTokenOut:
    jest.requireActual<typeof import('lib/epoch/bridge')>('lib/epoch/bridge').evmToMidenMinTokenOut,
  useEpochStore: Object.assign((selector: (s: typeof epochState) => unknown) => selector(epochState), {
    getState: () => epochState
  })
}));

jest.mock('lib/miden/activity', () => ({
  initiateBridgedReceiveTransaction: jest.fn(),
  updateBridgedReceivePhase: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn()
}));

// The banner renders nothing on mainnet: pin a test network so its assertion does not rest on jest.setup's default.
let mockTestNetwork: 'testnet' | 'devnet' = 'testnet';
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getTestNetworkNameKey: () => mockTestNetwork
}));

// The sheet the banner opens needs a router this suite does not mount; it is never opened here.
jest.mock('components/NetworkModeSheet', () => ({
  NetworkModeSheet: () => null
}));

const mockMobileBackHandlers = new Set<() => boolean | void>();
jest.mock('lib/mobile/useMobileBackHandler', () => ({
  useMobileBackHandler: (handler: () => boolean | void, deps: React.DependencyList) => {
    const { useEffect } = jest.requireActual<typeof import('react')>('react');
    useEffect(() => {
      mockMobileBackHandlers.add(handler);
      return () => {
        mockMobileBackHandlers.delete(handler);
      };
      // Match the production hook: re-register when the caller's declared dependencies change.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, deps);
  }
}));
const pressMobileBack = () => {
  for (const handler of [...mockMobileBackHandlers].reverse()) if (handler() === true) return true;
  return false;
};

// The signer flavour: the wagmi one unless a case selects the native Reown one. The session-chain
// check passes unless a case refuses the chain; the error class is the real one the screen maps.
let mockNativeReown = false;
// The fee read hits the chain; here the wallet estimates, as it does when the read fails.
jest.mock('lib/walletconnect/fees', () => ({ readNativeFeeFields: async () => ({}) }));

jest.mock('lib/walletconnect/native', () => ({
  isNativeReownAvailable: () => mockNativeReown,
  NativeReown: { sendTransaction: jest.fn() },
  NativeSessionChainNotApprovedError:
    jest.requireActual<typeof import('lib/walletconnect/native')>('lib/walletconnect/native')
      .NativeSessionChainNotApprovedError,
  prepareNativeSessionChain: jest.fn().mockResolvedValue(undefined),
  unwrapNativeResult: (value: unknown) => value
}));

// This suite deposits from an external wallet: no account has a relay address, and no case builds a relay provider
// (`EvmBridgeDepositScreen.relay.test.tsx` covers the relay source).
jest.mock('lib/evm-relay/source', () => ({
  relayServesChain: () => false,
  buildRelayProvider: () => {
    throw new Error('this suite has no relay source');
  },
  findRelaySource: () => null,
  relaySourceOf: () => null
}));

jest.mock('lib/walletconnect/receipt', () => ({
  EvmTransactionRevertedError: jest.requireActual('lib/walletconnect/receipt').EvmTransactionRevertedError,
  waitForEvmReceipt: jest.fn().mockResolvedValue(undefined),
  readEvmErc20Allowance: jest.fn()
}));

let mockGetChain = (_chainId: number) => ({ rpcUrl: 'https://rpc.test', name: 'Sepolia' });
jest.mock('lib/walletconnect/config', () => ({
  ...jest.requireActual('lib/walletconnect/config'),
  DEFAULT_CHAIN_ID: 11155111,
  // Circle's test source and every chain an Epoch route case reads.
  SUPPORTED_CHAINS: [{ id: 5042002 }, { id: 11155111 }, { id: 84532 }],
  getChain: (chainId: number) => mockGetChain(chainId)
}));

/** The handlers the screen last rendered into the form and the drawers: a guard is driven through them directly. */
let mockLastOpenTokenDrawer: () => void = () => undefined;
let mockLastAmountChange: (value: string) => void = () => undefined;
let mockLastTokenSelect: (token: DepositToken) => void = () => undefined;
let mockLastErc20Rows: { name: string }[] = [];
let mockLastConnectAnother: () => void = () => undefined;
let mockLastRouteChange: (route: string) => void = () => undefined;
let mockFormGuardFrames: Array<{
  tokenBalance: number | null;
  isValidAmount: boolean;
  balanceUnreadable: boolean | undefined;
  onContinue: () => void;
}> = [];
let mockReviewGuardFrames: Array<{ canConfirm: boolean; onConfirm: () => unknown }> = [];
let mockChangeDepositAmount: (amount: string) => void;

// Step components stubbed down to the affordances the deposit path needs.
jest.mock('./EvmBridgeDepositForm', () => {
  const legacy = (() => ({
    EvmBridgeDepositForm: ({
      token,
      tokenLabel,
      arrivingName,
      amount,
      isValidAmount,
      balanceUnreadable,
      error,
      errorId,
      onAmountChange,
      onContinue,
      onSelectToken,
      onSwitch
    }: {
      token: { balance: number | null };
      tokenLabel: string;
      arrivingName: string;
      amount: string;
      isValidAmount: boolean;
      balanceUnreadable?: boolean;
      error?: string;
      errorId?: string | null;
      onAmountChange: (value: string) => void;
      onContinue: () => void;
      onSelectToken: () => void;
      onSwitch?: () => void;
    }) => {
      mockLastOpenTokenDrawer = onSelectToken;
      mockLastAmountChange = onAmountChange;
      mockChangeDepositAmount = onAmountChange;
      return (
        <div>
          <span data-testid="form-ready">{String(isValidAmount)}</span>
          <span data-testid="form-error" data-error-id={String(errorId)}>
            {error}
          </span>
          <span data-testid="form-balance">
            {balanceUnreadable && token.balance === null
              ? 'unavailable'
              : token.balance === null
                ? 'loading'
                : token.balance}
          </span>
          <span data-testid="form-amount">{amount}</span>
          <span data-testid="form-token">{tokenLabel}</span>
          <span data-testid="form-arriving">{`arrives as ${arrivingName}`}</span>
          <button data-testid="set-amount" onClick={() => onAmountChange('1.5')}>
            amount
          </button>
          <button data-testid="set-amount-padded" onClick={() => onAmountChange('1.5050')}>
            padded amount
          </button>
          <button data-testid="set-amount-four-places" onClick={() => onAmountChange('10.6512')}>
            four-place amount
          </button>
          <button data-testid="set-precise-amount" onClick={() => onAmountChange('1.23456789')}>
            precise amount
          </button>
          <button data-testid="set-sub-delivery-amount" onClick={() => onAmountChange('0.00000099')}>
            sub-delivery amount
          </button>
          <button data-testid="open-token-drawer" onClick={onSelectToken}>
            token
          </button>
          <button data-testid="switch-wallet" onClick={onSwitch}>
            switch
          </button>
          <button data-testid="continue" onClick={onContinue}>
            continue
          </button>
        </div>
      );
    }
  }))();
  return {
    ...legacy,
    EvmBridgeDepositForm: (
      props: React.ComponentProps<typeof import('./EvmBridgeDepositForm').EvmBridgeDepositForm>
    ) =>
      mockRealBridgeDisplays
        ? (() => {
            mockFormGuardFrames.push({
              tokenBalance: props.token.balance,
              isValidAmount: props.isValidAmount,
              balanceUnreadable: props.balanceUnreadable,
              onContinue: props.onContinue
            });
            return React.createElement(
              jest.requireActual<typeof import('./EvmBridgeDepositForm')>('./EvmBridgeDepositForm')
                .EvmBridgeDepositForm,
              props
            );
          })()
        : legacy.EvmBridgeDepositForm(props)
  };
});

/** The Review's latest Confirm handler: a tap can land on Review while the Navigator is leaving it. */
let mockLastReviewConfirm: () => unknown = () => undefined;
// The real `arrivingTokenName`, so the amount step names the arriving token by the rule the Review renders with.
jest.mock('./EvmBridgeDepositReview', () => {
  const legacy = (() => ({
    ...jest.requireActual<typeof import('./EvmBridgeDepositReview')>('./EvmBridgeDepositReview'),
    EvmBridgeDepositReview: ({
      amount,
      sourceQuote,
      outputAmount,
      label,
      promptContract,
      epochResourceLockRequired,
      epochQuoteTransactions,
      error,
      onConfirm
    }: {
      amount: string;
      sourceQuote?: TokenPriceInfo;
      outputAmount?: string;
      label?: string;
      promptContract?: string;
      epochResourceLockRequired?: boolean;
      epochQuoteTransactions?: Array<{ target: string }>;
      error?: string | null;
      onConfirm: () => void;
    }) => {
      mockLastReviewConfirm = onConfirm;
      return (
        <div>
          <span data-testid="review-label">{label}</span>
          <span data-testid="review-amount">{amount}</span>
          <span data-testid="review-price">{sourceQuote?.price}</span>
          <span data-testid="review-output">{outputAmount}</span>
          <span data-testid="review-contract">{promptContract}</span>
          <span data-testid="review-resource-lock">{String(epochResourceLockRequired)}</span>
          <span data-testid="review-quote-target">{epochQuoteTransactions?.[0]?.target}</span>
          {error ? <span data-testid="review-error">{error}</span> : null}
          <button data-testid="confirm-deposit" onClick={onConfirm}>
            confirm
          </button>
        </div>
      );
    }
  }))();
  return {
    ...legacy,
    EvmBridgeDepositReview: (
      props: React.ComponentProps<typeof import('./EvmBridgeDepositReview').EvmBridgeDepositReview>
    ) =>
      mockRealBridgeDisplays
        ? (() => {
            mockReviewGuardFrames.push({ canConfirm: Boolean(props.canConfirm), onConfirm: props.onConfirm });
            return React.createElement(
              jest.requireActual<typeof import('./EvmBridgeDepositReview')>('./EvmBridgeDepositReview')
                .EvmBridgeDepositReview,
              props
            );
          })()
        : legacy.EvmBridgeDepositReview(props)
  };
});

jest.mock('./EvmBridgeDepositStatus', () => {
  const legacy = (() => ({
    EvmBridgeDepositStatus: ({
      awaitingNextConfirmation,
      onDone
    }: {
      awaitingNextConfirmation?: boolean;
      onDone?: () => void;
    }) => (
      <div data-testid="deposit-status" data-awaiting={String(Boolean(awaitingNextConfirmation))}>
        <button type="button" data-testid="status-done" onClick={onDone}>
          done
        </button>
      </div>
    )
  }))();
  return {
    ...legacy,
    EvmBridgeDepositStatus: (
      props: React.ComponentProps<typeof import('./EvmBridgeDepositStatus').EvmBridgeDepositStatus>
    ) =>
      mockRealBridgeDisplays
        ? React.createElement(
            jest.requireActual<typeof import('./EvmBridgeDepositStatus')>('./EvmBridgeDepositStatus')
              .EvmBridgeDepositStatus,
            props
          )
        : legacy.EvmBridgeDepositStatus(props)
  };
});

// This realm's bridge config, for anything under the screen that reads it: the real, unloaded one, or the loaded testnet
// one a case sets. The screen's own labels read the screen's snapshot above, so a label case sets both alike.
let mockBridgeSnapshot: BridgeConfigSnapshot | undefined;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockBridgeSnapshot)
);

jest.mock('./EvmBridgeTokenDrawer', () => ({
  EvmBridgeTokenDrawer: ({
    open,
    onSelect,
    erc20Unavailable,
    erc20ListLoading,
    circleUsdcBalance,
    circleUsdcBalanceValue,
    circleUsdcLoading,
    erc20Rows = []
  }: {
    open: boolean;
    onSelect: (token: DepositToken) => void;
    erc20Unavailable?: boolean;
    erc20ListLoading?: boolean;
    circleUsdcBalance?: string;
    circleUsdcBalanceValue?: bigint | null;
    circleUsdcLoading?: boolean;
    erc20Rows?: { name: string }[];
  }) => {
    mockLastTokenSelect = onSelect;
    mockLastCircleBalance = circleUsdcBalance;
    mockLastCircleBalanceValue = circleUsdcBalanceValue;
    mockLastCircleLoading = circleUsdcLoading;
    mockLastErc20Rows = erc20Rows;
    return open ? (
      <>
        <button data-testid="pick-eth" onClick={() => onSelect('ETH')}>
          ETH
        </button>
        {erc20Unavailable && <span data-testid="bridge-token-list-unavailable" />}
        {erc20ListLoading && <span data-testid="holdings-pending" />}
      </>
    ) : null;
  }
}));

jest.mock('./EvmSwitchWalletDrawer', () => ({
  EvmSwitchWalletDrawer: ({ open, onConnectAnother }: { open: boolean; onConnectAnother: () => void }) => {
    mockLastConnectAnother = onConnectAnother;
    return open ? (
      <button data-testid="connect-another" onClick={onConnectAnother}>
        connect another
      </button>
    ) : null;
  }
}));

jest.mock('./EvmBridgeUsdcxRoute', () => ({
  EvmBridgeUsdcxRoute: ({
    onConfirm,
    onSelectCircle,
    fast
  }: React.ComponentProps<typeof import('./EvmBridgeUsdcxRoute').EvmBridgeUsdcxRoute>) => (
    <div>
      <span data-testid="selected-route">{fast?.selected ? 'epoch' : 'usdcx'}</span>
      <span data-testid="receive-route-payouts">{JSON.stringify({ epoch: fast?.payout })}</span>
      <span data-testid="receive-fast-fee">{fast?.feeUsd}</span>
      <button data-testid="pick-circle-route" onClick={onSelectCircle}>
        Circle
      </button>
      <button data-testid="usdcx-confirm-route" onClick={onConfirm}>
        route
      </button>
    </div>
  )
}));

jest.mock('screens/send-flow/Route', () => ({
  Route: ({
    notice,
    route,
    payouts,
    fastFeeUsd,
    confirmDisabled,
    onRouteChange,
    onConfirm
  }: {
    notice?: React.ReactNode;
    route: string;
    payouts?: unknown;
    fastFeeUsd?: number;
    confirmDisabled?: boolean;
    onRouteChange: (route: string) => void;
    onConfirm: () => void;
  }) => {
    mockLastRouteChange = onRouteChange;
    return (
      <div>
        <span data-testid="route-notice">{notice}</span>
        <span data-testid="selected-route">{route}</span>
        <span data-testid="receive-route-payouts">{JSON.stringify(payouts ?? {})}</span>
        <span data-testid="receive-fast-fee">{fastFeeUsd}</span>
        <button data-testid="pick-receive-fast" onClick={() => onRouteChange('epoch')}>
          fast
        </button>
        <button data-testid="pick-slow" onClick={() => onRouteChange('agglayer')}>
          slow
        </button>
        <button data-testid="confirm-route" disabled={confirmDisabled} onClick={onConfirm}>
          route
        </button>
      </div>
    );
  }
}));

const midenAccount = { publicKey: 'mtst1account' };

/** A 32-byte word: what an `eth_call` returns, and a hex `eth_getBalance` parses as well. */
const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`;
/** More of every token than any case types. */
const FUNDED = 10n ** 30n;
/** Every RPC read answers `balance`, the ETH and USDC reads alike; a null balance fails every read. */
const answerBalance = (balance: bigint | null) => {
  global.fetch = jest.fn().mockResolvedValue({
    json: async () => (balance === null ? { error: { message: 'rpc down' } } : { result: word(balance) })
  }) as never;
};
interface BalanceRpcPayload {
  method: string;
  params?: unknown[];
}
interface HeldBalanceRead {
  url: string;
  method: string;
  account?: string;
  contract?: string;
  selector?: string;
  signal?: AbortSignal;
  resolve: (balance: bigint) => void;
}
interface ExpectedBalanceRead {
  url: string;
  method: string;
  account: string;
  contract?: string;
  selector?: string;
}
let mockRestoreHeldFetch: (() => void) | undefined;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const parseBalanceRpcPayload = (value: unknown): BalanceRpcPayload | undefined => {
  if (!isRecord(value) || typeof value.method !== 'string') return undefined;
  return {
    method: value.method,
    params: Array.isArray(value.params) ? value.params : undefined
  };
};
const holdBalanceReads = (): HeldBalanceRead[] => {
  const originalFetch = global.fetch;
  const held: HeldBalanceRead[] = [];
  global.fetch = jest.fn(async (...args: Parameters<typeof fetch>) => {
    const [input, init] = args;
    let payload: BalanceRpcPayload | undefined;
    try {
      payload = parseBalanceRpcPayload(JSON.parse(String(init?.body ?? '{}')));
    } catch {
      return originalFetch(input, init);
    }
    if (!payload) return originalFetch(input, init);
    const first = payload.params?.[0];
    const call = isRecord(first) ? first : undefined;
    const data = typeof call?.data === 'string' ? call.data : undefined;
    const selector = data?.slice(0, 10).toLowerCase();
    const isBalanceRead =
      payload.method === 'eth_getBalance' ||
      (payload.method === 'eth_call' && (selector === '0x70a08231' || selector === '0xf8b2cb4f'));
    if (!isBalanceRead) return originalFetch(input, init);
    const account =
      payload.method === 'eth_getBalance' && typeof first === 'string'
        ? first
        : data === undefined
          ? undefined
          : `0x${data.slice(-40)}`;
    return new Promise<Response>(resolve => {
      held.push({
        url: String(input),
        method: payload.method,
        account,
        contract: typeof call?.to === 'string' ? call.to : undefined,
        selector,
        signal: init?.signal ?? undefined,
        resolve: balance => resolve({ json: async () => ({ result: word(balance) }) } as never)
      });
    });
  }) as never;
  mockRestoreHeldFetch = () => {
    global.fetch = originalFetch;
    mockRestoreHeldFetch = undefined;
  };
  return held;
};
const matchesBalanceRead = (request: HeldBalanceRead, expected: ExpectedBalanceRead) =>
  request.url === expected.url &&
  request.method === expected.method &&
  request.account?.toLowerCase() === expected.account.toLowerCase() &&
  request.contract?.toLowerCase() === expected.contract?.toLowerCase() &&
  request.selector === expected.selector;
const requireHeldBalanceRead = (requests: HeldBalanceRead[], expected: ExpectedBalanceRead) => {
  const request = requests.find(candidate => matchesBalanceRead(candidate, expected));
  if (!request)
    throw new Error(
      `No held balance read matched ${JSON.stringify(expected)}; observed ${JSON.stringify(
        requests.map(({ url, method, account, contract, selector }) => ({ url, method, account, contract, selector }))
      )}`
    );
  return request;
};
const balanceTooLow = (balance: string, token: string) =>
  `bridgeDepositBalanceTooLow ${JSON.stringify({ balance, token, network: 'Sepolia' })}`;

// The failure write the screen makes: the row's text, and the step and error its crash report names.
// A balance the check refused for its amount, or could not read; every other failure carries no balance check.
const BALANCE_CHECK_OF: Record<string, string> = {
  bridgeDepositBalanceTooLow: 'too_low',
  usdcxDepositFeeAboveBalance: 'too_low',
  bridgeDepositBalanceReadFailed: 'read_failed'
};
const failedAt = (
  step: string,
  error: string,
  errorId = 'raw_bridge_deposit_failed',
  requestClient?: 'native_reown' | 'wagmi'
) => ({
  error,
  errorId,
  failure: {
    step,
    cause: expect.any(Error),
    ...(BALANCE_CHECK_OF[errorId] === undefined ? {} : { balanceCheck: BALANCE_CHECK_OF[errorId] }),
    ...(requestClient === undefined ? {} : { requestClient }),
    origin: 'deposit_screen'
  }
});
/** The library error the crash report names for the cause the last failure write handed it. */
const reportedEvmError = (): string =>
  bridgeReceiveLibraryError(
    jest
      .mocked(updateBridgedReceivePhase)
      .mock.calls.filter(([, phase]) => phase === 'failed')
      .at(-1)?.[2]?.failure?.cause
  );

/** Drive the ETH + Slow route to Review, the deposit path with no quote needed. */
const settle = () =>
  act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });

const reachReview = async (amountButton = 'set-amount', expectReview = true) => {
  fireEvent.click(screen.getByTestId('open-token-drawer'));
  await settle();
  fireEvent.click(screen.getByTestId('pick-eth'));
  await settle();
  fireEvent.click(screen.getByTestId(amountButton));
  await settle();
  fireEvent.click(screen.getByTestId('continue'));
  await settle();
  fireEvent.click(await screen.findByTestId('pick-slow'));
  await settle();
  fireEvent.click(screen.getByTestId('confirm-route'));
  if (expectReview) await screen.findByTestId('confirm-deposit');
};

/**
 * A Fast quote for the padded typed amount: `minTokenOut` is what 1.5050 asks for (1.505 at the
 * faucet's 6 decimals), `tokenOut` a quote of 10, and `tokenIn` a deposit of 10.6512 at 18. Both
 * need more than two decimals so typed, rounded up, half-up and rounded down each read differently.
 */
const quoteFast = (
  resourceLockRequired = true,
  transactions: Array<{ target: string; value: string; callData: string; chainId: number }> = [],
  params: Record<string, unknown> = {}
) =>
  Object.assign(epochState, {
    quoteEVMToMiden: jest.fn().mockResolvedValue(undefined),
    status: 'quoted',
    flow: 'evm-to-miden',
    quote: {
      params: {
        sourceChainId: 11155111,
        destinationChainId: 1,
        evmTokenAddress: '0x00000000000000000000000000000000000000c0',
        evmSourceAddress: EVM_ADDRESS,
        midenRecipientId: midenAccount.publicKey,
        midenFaucetId: '0x00000000000000000000000000e2e0',
        minTokenOut: '1505000',
        ...params
      },
      quoteResult: { tokenIn: '10651200000000000000', tokenOut: '10000000', resourceLockRequired, transactions }
    }
  });

const reachFastReview = async (expectReview = true) => {
  fireEvent.click(screen.getByTestId('set-amount-padded'));
  await settle();
  fireEvent.click(screen.getByTestId('continue'));
  await settle();
  fireEvent.click(await screen.findByTestId('confirm-route'));
  if (expectReview) await screen.findByTestId('confirm-deposit');
};

/** Drive USDC (the default token) + Slow route to Review. The amount is typed on the default Fast route, which quotes it. */
const reachSlowUsdcReview = async (expectReview = true) => {
  Object.assign(epochState, { quoteEVMToMiden: jest.fn().mockResolvedValue(undefined) });
  fireEvent.click(screen.getByTestId('set-amount-four-places'));
  await settle();
  fireEvent.click(screen.getByTestId('continue'));
  await settle();
  fireEvent.click(await screen.findByTestId('pick-slow'));
  await settle();
  fireEvent.click(screen.getByTestId('confirm-route'));
  if (expectReview) await screen.findByTestId('confirm-deposit');
  else await settle();
};

const connectAnother = jest.fn();
// A real address: the USDC balance read refuses anything else, and the form holds Continue until that read lands.
const EVM_ADDRESS = '0x00000000000000000000000000000000000000e0';
const NEXT_EVM_ADDRESS = '0x00000000000000000000000000000000000000e2';
let mockReviewedEvmAddress = EVM_ADDRESS;
let mockLiveEvmAddress: string | undefined;

jest.mock('lib/epoch/client', () => ({
  getEvmConnection: async () => ({
    address: mockLiveEvmAddress ?? mockReviewedEvmAddress,
    isNative: mockNativeReown,
    chainId: mockAgglayerChainId
  })
}));

beforeEach(() => {
  mockLiveEvmAddress = undefined;
});

const depositScreen = (
  reportDeposit?: ReportDeposit,
  evmAddress = EVM_ADDRESS,
  fundFlow?: FundFlowTelemetry,
  onClose: () => void = jest.fn(),
  retainDepositAttempt?: () => () => void
) => {
  mockReviewedEvmAddress = evmAddress;
  return (
    <EvmBridgeDepositScreen
      evmAddress={evmAddress}
      midenAccount={midenAccount as never}
      onConnectAnother={connectAnother}
      onClose={onClose}
      reportDeposit={reportDeposit}
      fundFlow={fundFlow}
      retainDepositAttempt={retainDepositAttempt}
    />
  );
};

const renderScreen = (
  reportDeposit?: ReportDeposit,
  fundFlow?: FundFlowTelemetry,
  onClose?: () => void,
  retainDepositAttempt?: () => () => void
) => render(depositScreen(reportDeposit, EVM_ADDRESS, fundFlow, onClose, retainDepositAttempt));

type ConfigMove = (config: NonNullable<MockSnapshot['config']>) => MockSnapshot['config'];
const CONFIG_MOVES: [string, ConfigMove, Record<string, unknown>][] = [
  ['the allocator', config => updateMockConfig(config, { allocatorUrl: 'https://moved.test' }), {}],
  [
    'the Miden USDC faucet',
    config => updateMockConfig(config, { midenUsdcFaucet: '0x00000000000000000000000000e2e1' }),
    { midenFaucetId: '0x00000000000000000000000000e2e1' }
  ]
];
const NO_MIDEN_USDC: [string, ConfigMove] = [
  'the Miden USDC faucet, to none',
  config => updateMockConfig(config, { midenUsdcFaucet: '' })
];

/** Quotes as the store does, quoting then quoted, and renders each landed quote as its subscribers would. */
const quoteMovingTheStore = (rerender: () => void) =>
  jest.fn(async () => {
    Object.assign(epochState, { status: 'quoting', flow: 'evm-to-miden', error: null });
    await Promise.resolve();
    Object.assign(epochState, { status: 'quoted' });
    rerender();
  });

describe('EvmBridgeDepositScreen deposit reporting', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMobileBackHandlers.clear();
    mockAvailability = {};
    mockAgglayerChainId = 11155111;
    mockSnapshot = READY_SNAPSHOT;
    mockTestNetwork = 'testnet';
    mockEvmUsdcSymbol = 'USDC';
    mockMutateAsync.mockReset();
    jest.mocked(readEvmErc20Allowance).mockResolvedValue(0n);
    jest.mocked(initiateBridgedReceiveTransaction).mockResolvedValue('bridge-tx');
    answerBalance(FUNDED);
  });

  // The Fast case below quotes into the shared store; every case starts from it idle.
  afterEach(() => {
    Object.assign(epochState, idleEpoch);
    mockBridgeSnapshot = undefined;
    mockWebProviderConnected = true;
    mockNativeEthToken = null;
    mockNativeQuotePrice = false;
    mockTokenPrices = {};
    mockPriceSymbols.clear();
  });

  const readReceivePayouts = () => JSON.parse(screen.getByTestId('receive-route-payouts').textContent ?? '{}');
  const selectedReceiveRoute = () => screen.getByTestId('selected-route').textContent;
  const sharedNativeEpoch: EpochDepositToken = {
    key: 'ETH',
    address: ZERO_EVM_ADDRESS,
    chainId: 11155111,
    symbol: 'ETH',
    decimals: 18,
    midenFaucetId: '0x00000000000000000000000000e2e1',
    midenSymbol: 'ETH',
    midenDecimals: 6
  };
  const sharedCircleEpoch: EpochDepositToken = {
    ...sharedNativeEpoch,
    key: 'USDC',
    address: '0x3600000000000000000000000000000000000000',
    chainId: 5042002,
    symbol: 'USDC',
    decimals: 6,
    midenSymbol: 'USDC'
  };

  async function openSharedReceiveRoute(token: EpochDepositToken, balance: bigint) {
    mockEpochTokens = [token];
    if (token === sharedCircleEpoch) {
      const config = READY_SNAPSHOT.config!;
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      mockSnapshot = {
        ...READY_SNAPSHOT,
        config: {
          ...config,
          supportedEvmChains: { ...TEST_BRIDGE_CONFIG.supportedEvmChains, ...config.supportedEvmChains }
        }
      };
    } else {
      mockNativeQuotePrice = true;
      mockPriceSymbols.set(token.midenFaucetId!, 'ETH');
      mockTokenPrices = {
        ETH: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'market', observedAt: Date.now() }
      };
    }
    answerBalance(balance);
    const quote = jest.fn(async (params: { minTokenOut: string }, _sender: string) => {
      await Promise.resolve();
      const isSecondAmount = params.minTokenOut === '1505000';
      const tokenIn = (isSecondAmount ? 1_630n : 1_750n) * 10n ** BigInt(token.decimals - 3);
      Object.assign(epochState, {
        status: 'quoted',
        flow: 'evm-to-miden',
        quote: { params, quoteResult: { tokenIn: String(tokenIn), tokenOut: params.minTokenOut } }
      });
      view.rerender(depositScreen());
    });
    Object.assign(epochState, { quoteEVMToMiden: quote });
    const view = renderScreen();
    if (token === sharedNativeEpoch) {
      fireEvent.click(screen.getByTestId('open-token-drawer'));
      fireEvent.click(await screen.findByTestId('pick-eth'));
    }
    await settle();
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();
    fireEvent.click(screen.getByTestId('continue'));
    await screen.findByTestId('selected-route');
    await settle();
    return { quote, view };
  }

  it.each([
    { label: 'Circle USDC', token: sharedCircleEpoch, alternate: 'usdcx', pick: 'pick-circle-route', fee: 0.125 },
    { label: 'native ETH', token: sharedNativeEpoch, alternate: 'agglayer', pick: 'pick-slow', fee: 0.25 }
  ])('refreshes the $label Fast comparison without replacing a manual alternate selection', async input => {
    const { token, alternate, pick, fee } = input;
    // The balance covers the refreshed 1.63 Fast quote, but not the initial 1.75 quote.
    const { quote } = await openSharedReceiveRoute(token, 17n * 10n ** BigInt(token.decimals - 1));
    const initialRoute = selectedReceiveRoute();
    const initialPayout = readReceivePayouts().epoch?.amount;
    const initialCalls = quote.mock.calls.length;
    fireEvent.click(screen.getByTestId(pick));
    act(() => mockChangeDepositAmount('1.505'));
    await settle();

    expect({
      initialRoute,
      initialPayout,
      route: selectedReceiveRoute(),
      calls: quote.mock.calls.length - initialCalls,
      minTokenOut: quote.mock.lastCall?.[0].minTokenOut,
      payout: readReceivePayouts().epoch?.amount,
      fee: Number(screen.getByTestId('receive-fast-fee').textContent || NaN)
    }).toEqual({
      initialRoute: alternate,
      initialPayout: '1.5',
      route: alternate,
      calls: 1,
      minTokenOut: '1505000',
      payout: '1.505',
      fee
    });
  });

  it('omits Fast USD fee for nominal or stale quotes and clears it on expiry', async () => {
    const now = Date.now();
    const { view } = await openSharedReceiveRoute(sharedNativeEpoch, FUNDED);
    expect(screen.getByTestId('receive-fast-fee')).not.toBeEmptyDOMElement();

    mockTokenPrices = {
      ETH: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'nominal', observedAt: now }
    };
    view.rerender(depositScreen());
    expect(screen.getByTestId('receive-fast-fee')).toBeEmptyDOMElement();

    mockTokenPrices = {
      ETH: {
        price: 2,
        change24h: 0,
        percentageChange24h: 0,
        kind: 'market',
        observedAt: now - USD_QUOTE_MAX_AGE_MS - 1
      }
    };
    view.rerender(depositScreen());
    expect(screen.getByTestId('receive-fast-fee')).toBeEmptyDOMElement();
  });

  it('clears a ready market Fast USD fee automatically when USD_QUOTE_MAX_AGE_MS elapses', async () => {
    jest.useFakeTimers({ advanceTimers: true });
    try {
      await openSharedReceiveRoute(sharedNativeEpoch, FUNDED);
      expect(screen.getByTestId('receive-fast-fee')).not.toBeEmptyDOMElement();

      act(() => {
        jest.advanceTimersByTime(USD_QUOTE_MAX_AGE_MS + 1);
      });
      expect(screen.getByTestId('receive-fast-fee')).toBeEmptyDOMElement();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps manually selected Fast on definitive Fast unavailability', async () => {
    const { view } = await openSharedReceiveRoute(sharedNativeEpoch, FUNDED);
    fireEvent.click(screen.getByTestId('pick-slow'));
    expect(selectedReceiveRoute()).toBe('agglayer');
    fireEvent.click(screen.getByTestId('pick-receive-fast'));
    await waitFor(() => expect(screen.getByTestId('selected-route')).toHaveTextContent(/^epoch$/));

    mockAvailability = { fastBridgeIn: { state: 'unavailable', reason: 'service-down', detail: 'down' } };
    view.rerender(depositScreen());

    expect(selectedReceiveRoute()).toBe('epoch');
    expect(screen.getByTestId('confirm-route')).toBeDisabled();
  });

  it('demotes only an automatically promoted Fast route after definitive unavailability', async () => {
    const { view } = await openSharedReceiveRoute(sharedNativeEpoch, FUNDED);
    const promoted = selectedReceiveRoute();
    mockAvailability = { fastBridgeIn: { state: 'loading' } };
    view.rerender(depositScreen());
    const loading = selectedReceiveRoute();
    Object.assign(epochState, { status: 'quoting' });
    mockAvailability = { fastBridgeIn: { state: 'unavailable', reason: 'service-down', detail: 'down' } };
    view.rerender(depositScreen());
    const quoting = selectedReceiveRoute();
    Object.assign(epochState, { status: 'quoted' });
    view.rerender(depositScreen());
    const unavailable = selectedReceiveRoute();

    expect({ promoted, loading, quoting, unavailable }).toEqual({
      promoted: 'epoch',
      loading: 'epoch',
      quoting: 'epoch',
      unavailable: 'agglayer'
    });
  });

  it.each([true, false])(
    'shows the native AggLayer floor only when the registry has the token (%s)',
    async hasToken => {
      const nativeFaucet = '0x00000000000000000000000000f3f1';
      const typed = '1.234567890123456789';
      mockNativeEthToken = hasToken
        ? { midenFaucetId: nativeFaucet, originToken: ZERO_EVM_ADDRESS, originNetwork: 0, scale: 10 }
        : null;
      renderScreen();
      fireEvent.click(screen.getByTestId('open-token-drawer'));
      fireEvent.click(await screen.findByTestId('pick-eth'));
      act(() => mockChangeDepositAmount(typed));
      await settle();
      fireEvent.click(screen.getByTestId('continue'));
      await settle();
      const agglayer = readReceivePayouts().agglayer;
      fireEvent.click(screen.getByTestId('confirm-route'));
      const review = await screen.findByTestId('review-output');
      expect({ agglayer, review: review.textContent }).toEqual({
        agglayer: hasToken ? { assetId: nativeFaucet, amount: '1.23456789', symbol: 'ETH' } : undefined,
        review: hasToken ? '1.23456789' : typed
      });
      expect(screen.getByTestId('review-amount')).toHaveTextContent(typed);
    }
  );

  it('retries a failed Epoch quote from the Route step with unchanged inputs before opening Review', async () => {
    const quote = jest
      .fn(async (params: { minTokenOut: string }, _sender: string) => {
        Object.assign(epochState, {
          status: 'quoted',
          flow: 'evm-to-miden',
          error: null,
          quote: {
            params,
            quoteResult: { tokenIn: '1500000000000000000', tokenOut: '1500000' }
          }
        });
        view.rerender(depositScreen());
      })
      .mockImplementationOnce(async () => {
        Object.assign(epochState, { status: 'failed', flow: 'evm-to-miden', error: 'synthetic quote refusal' });
        view.rerender(depositScreen());
        throw new Error('synthetic quote refusal');
      });
    Object.assign(epochState, { quoteEVMToMiden: quote });
    const view = renderScreen();
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();
    fireEvent.click(screen.getByTestId('continue'));
    await settle();
    expect(quote).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('review-output')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('confirm-route'));
    await settle();

    expect(screen.queryByTestId('review-output')).not.toBeInTheDocument();
    expect(quoteExecutorBurn).not.toHaveBeenCalled();
    expect(quote.mock.calls).toEqual([quote.mock.calls[0], quote.mock.calls[0]]);
    fireEvent.click(screen.getByTestId('confirm-route'));
    expect(await screen.findByTestId('review-output')).toHaveTextContent(/^1\.5$/);
    expect(quote).toHaveBeenCalledTimes(2);
    expect(quoteExecutorBurn).not.toHaveBeenCalled();
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
  });

  it('disables withdrawal from the Fast route before it permits a new bridge deposit', async () => {
    quoteFast();
    jest.mocked(readCompactLockState).mockResolvedValueOnce({ balance: 0n, withdrawal: { status: 'Enabled' } });
    renderScreen();
    fireEvent.click(screen.getByTestId('set-amount-padded'));
    await settle();
    fireEvent.click(screen.getByTestId('continue'));
    const disable = await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' });
    const quoteCalls = epochState.quoteEVMToMiden.mock.calls.length;

    expect(screen.queryByTestId('confirm-route')).not.toBeInTheDocument();
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    fireEvent.click(disable);
    await screen.findByTestId('confirm-route');

    expect(cancelLockWithdrawal).toHaveBeenCalledWith({
      chainId: 11155111,
      lockId: '42',
      sponsorAddress: EVM_ADDRESS
    });
    expect(epochState.quoteEVMToMiden).toHaveBeenCalledTimes(quoteCalls + 1);
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-route'));
    await screen.findByTestId('confirm-deposit');
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
  });

  it('checks again on Review if withdrawal became active after route selection', async () => {
    quoteFast();
    jest
      .mocked(readCompactLockState)
      .mockResolvedValueOnce({ withdrawal: { status: 'Disabled' } })
      .mockResolvedValueOnce({ withdrawal: { status: 'Pending' } });
    renderScreen();
    await reachFastReview(false);

    fireEvent.click(await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' }));
    await screen.findByTestId('confirm-deposit');
    expect(cancelLockWithdrawal).toHaveBeenCalledWith({
      chainId: 11155111,
      lockId: '42',
      sponsorAddress: EVM_ADDRESS
    });
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
  });

  it('offers the Slow route without cancelling an active withdrawal', async () => {
    quoteFast();
    jest.mocked(readCompactLockState).mockResolvedValueOnce({ withdrawal: { status: 'Enabled' } });
    renderScreen();
    fireEvent.click(screen.getByTestId('set-amount-padded'));
    await settle();
    fireEvent.click(screen.getByTestId('continue'));
    fireEvent.click(await screen.findByTestId('bridge-withdrawal-alternative'));

    await screen.findByTestId('confirm-route');
    expect(cancelLockWithdrawal).not.toHaveBeenCalled();
    expect(screen.queryByTestId('bridge-withdrawal-disable')).not.toBeInTheDocument();
  });

  it('routes the deposit submission through the reporter', async () => {
    const reported = jest.fn();
    const reportDeposit: ReportDeposit = attempt => {
      reported();
      return attempt();
    };
    renderScreen(reportDeposit);

    await reachReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(reported).toHaveBeenCalledTimes(1);
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
  });

  it('lets the reporter see a failed submission', async () => {
    jest.mocked(initiateBridgedReceiveTransaction).mockRejectedValue(new Error('row failed'));
    const seen: unknown[] = [];
    const reportDeposit: ReportDeposit = async attempt => {
      try {
        return await attempt();
      } catch (err) {
        seen.push(err);
        throw err;
      }
    };
    renderScreen(reportDeposit);

    await reachReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(seen.length).toBeGreaterThan(0);
    // The screen still absorbs the failure rather than throwing out of the tap.
    expect(screen.getByTestId('confirm-deposit')).toBeInTheDocument();
  });

  it('still submits when no reporter is supplied', async () => {
    renderScreen();

    await reachReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
  });

  it('fails the AggLayer row at provider_unavailable, before any prompt, with no native or web provider', async () => {
    mockNativeReown = false;
    mockWebProviderConnected = false;
    renderScreen();

    await reachReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    await waitFor(() =>
      expect(updateBridgedReceivePhase).toHaveBeenCalledWith('bridge-tx', 'failed', {
        error: 'The connected EVM wallet provider is unavailable.',
        errorId: 'raw_bridge_deposit_failed',
        failure: { step: 'provider_unavailable', origin: 'deposit_screen' }
      })
    );
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(mockSwitchChainAsync).not.toHaveBeenCalled();
    expect(NativeReown.sendTransaction).not.toHaveBeenCalled();
    expect(prepareNativeSessionChain).not.toHaveBeenCalled();
  });

  it('names the USDC token USDC while no bridge config is loaded', () => {
    mockSnapshot = { status: 'loading', config: null, lastFetch: null };
    renderScreen();

    expect(screen.getByTestId('form-token')).toHaveTextContent(/^USDC$/);
  });

  it('names the USDC token by the testnet label once the config names the token', () => {
    mockSnapshot = TESTNET_SNAPSHOT;
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    renderScreen();

    expect(screen.getByTestId('form-token')).toHaveTextContent('Test Epoch USDC');
  });

  it('names the configured USDC by the testnet label on the Review', async () => {
    mockSnapshot = TESTNET_SNAPSHOT;
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    renderScreen();

    await reachSlowUsdcReview();

    expect(await screen.findByTestId('review-label')).toHaveTextContent('Test Epoch USDC');
  });

  // Off testnet no label applies, so the amount step must carry the symbol the token read gave, as the Review does.
  it('names the USDC on the amount step as the Review does, off testnet too', async () => {
    mockTestNetwork = 'devnet';
    mockEvmUsdcSymbol = 'USDC.e';
    renderScreen();
    expect(screen.getByTestId('form-token')).toHaveTextContent(/^USDC\.e$/);

    await reachSlowUsdcReview();

    expect(await screen.findByTestId('review-label')).toHaveTextContent(/^USDC\.e$/);
  });

  it('keeps ETH on its symbol on the Review on testnet', async () => {
    mockSnapshot = TESTNET_SNAPSHOT;
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    renderScreen();

    await reachReview();

    expect(await screen.findByTestId('review-label')).toHaveTextContent(/^ETH$/);
  });

  // The deposit is what the wallet signs for, so it rounds up: never less than leaves the account.
  it('shows the Fast-route deposit on the Review rounded up, never down or half-up', async () => {
    quoteFast();
    renderScreen();

    await reachFastReview();

    expect(await screen.findByTestId('review-amount')).toHaveTextContent(/^10\.66$/);
    await expect(idleEpoch.quoteEVMToMiden()).resolves.toBeUndefined();
  });

  it('shows The Compact as the Fast-route approval spender and deposit target', async () => {
    quoteFast();
    renderScreen();

    await reachFastReview();

    expect(screen.getByTestId('review-contract')).toHaveTextContent('0x00000000000000171ede64904551eeDF3C6C9788');
  });

  it('passes the Fast quote wallet calls to the review when existing collateral is used', async () => {
    quoteFast(false, [
      { chainId: 11155111, target: '0x1234567890123456789012345678901234567890', value: '0', callData: '0x12345678' }
    ]);
    renderScreen();

    await reachFastReview();

    expect(screen.getByTestId('review-resource-lock')).toHaveTextContent('false');
    expect(screen.getByTestId('review-quote-target')).toHaveTextContent('0x1234567890123456789012345678901234567890');
  });

  it('keeps the Fast-route review amount without inventing a nominal USD quote', async () => {
    quoteFast();
    renderScreen();

    await reachFastReview();

    expect(await screen.findByTestId('review-amount')).toHaveTextContent(/^10\.66$/);
    expect(screen.getByTestId('review-price')).toBeEmptyDOMElement();
  });

  it('keeps the Slow-route USDC review amount without inventing a nominal USD quote', async () => {
    renderScreen();

    await reachSlowUsdcReview();

    expect(await screen.findByTestId('review-amount')).toHaveTextContent(/^10\.6512$/);
    expect(screen.getByTestId('review-price')).toBeEmptyDOMElement();
  });

  it('shows the Fast "you receive" as the typed minTokenOut, not the quote', async () => {
    quoteFast();
    renderScreen();

    await reachFastReview();

    expect(await screen.findByTestId('review-output')).toHaveTextContent(/^1\.505$/);
  });

  it('stores the exact typed "you receive" on a Fast row, and the quoted tokenOut as its amount', async () => {
    quoteFast();
    renderScreen();

    await reachFastReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 10_000_000n, sourceAmount: '10.6512', outputAmount: '1.505' })
    );
  });

  it('shows a Slow-route amount on the Review as typed, without its trailing zero', async () => {
    renderScreen();

    await reachReview('set-amount-padded');

    expect(screen.getByTestId('review-amount')).toHaveTextContent(/^1\.505$/);
    expect(screen.getByTestId('review-output')).toHaveTextContent(/^1\.505$/);
  });

  it("keeps storing a Slow row's amounts exactly as typed", async () => {
    renderScreen();

    await reachReview('set-amount-padded');
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ sourceAmount: '1.5050', outputAmount: '1.5050' })
    );
  });

  it('bridges the Slow route through the L1 bridge and the rollup id the config names', async () => {
    mockSwitchChainAsync.mockClear();
    renderScreen();

    await reachReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    // A USDCx deposit may have left the web wallet on Arc or Base: the Slow route switches back before it signs.
    expect(mockSwitchChainAsync).toHaveBeenCalledWith({ chainId: 11155111 });
    expect(mockSwitchChainAsync.mock.invocationCallOrder[0]).toBeLessThan(
      mockMutateAsync.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );

    expect(mockMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        address: '0x00000000000000000000000000000000000000b2',
        functionName: 'bridgeAsset',
        args: [
          77,
          '0x00000000000000000000000000000000000000a1',
          1_500_000_000_000_000_000n,
          expect.any(String),
          true,
          '0x'
        ]
      })
    );
  });

  it('shows a Receive payout only for a quote matching the current wallet and amount', async () => {
    quoteFast();
    const view = renderScreen();

    fireEvent.click(screen.getByTestId('set-amount-padded'));
    await settle();
    fireEvent.click(screen.getByTestId('continue'));
    await settle();

    const payout = () => JSON.parse(screen.getByTestId('receive-route-payouts').textContent ?? '{}');
    expect(payout().epoch).toMatchObject({ amount: '10', symbol: 'USDC' });
    expect(screen.getByTestId('receive-fast-fee')).toHaveTextContent('0.65');

    quoteFast(true, [], { minTokenOut: '1500000' });
    view.rerender(depositScreen());
    expect(payout().epoch).toBeUndefined();
    expect(screen.getByTestId('receive-fast-fee')).toBeEmptyDOMElement();

    quoteFast();
    view.rerender(depositScreen(undefined, '0x00000000000000000000000000000000000000f1'));
    expect(screen.queryByText(/"amount":"10"/)).not.toBeInTheDocument();
  });

  it('keeps an eligible Epoch quote for comparison when AggLayer is selected and the amount changes', async () => {
    quoteFast();
    renderScreen();
    fireEvent.click(screen.getByTestId('set-amount-padded'));
    await settle();
    fireEvent.click(screen.getByTestId('continue'));
    await settle();

    epochState.reset.mockClear();
    fireEvent.click(await screen.findByTestId('pick-slow'));
    expect(epochState.reset).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('page-back'));
    fireEvent.click(await screen.findByTestId('set-amount'));
    await settle();

    expect(epochState.quoteEVMToMiden).toHaveBeenLastCalledWith(
      expect.objectContaining({ minTokenOut: '1500000' }),
      EVM_ADDRESS
    );
  });

  it('quotes the Fast route for the USDC pair the config names', async () => {
    const quoteEVMToMiden = jest.fn().mockResolvedValue(undefined);
    Object.assign(epochState, { quoteEVMToMiden });
    renderScreen();

    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();

    expect(quoteEVMToMiden).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceChainId: 11155111,
        evmTokenAddress: '0x00000000000000000000000000000000000000c0',
        midenFaucetId: '0x00000000000000000000000000e2e0',
        minTokenOut: '1500000'
      }),
      EVM_ADDRESS
    );
  });

  it('neither reads the USDC balance again nor re-quotes on a publish that moves no value they read', async () => {
    const quoteEVMToMiden = jest.fn().mockResolvedValue(undefined);
    Object.assign(epochState, { quoteEVMToMiden });
    renderScreen();
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();
    expect(quoteEVMToMiden).toHaveBeenCalledTimes(1);
    const reads = jest.mocked(global.fetch).mock.calls.length;

    act(() => publishSnapshot({ ...mockSnapshot, lastFetch: { at: 1, ok: true } }));
    expect(screen.getByTestId('form-balance')).not.toHaveTextContent('loading');
    await settle();

    expect(quoteEVMToMiden).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(reads);
  });

  it.each(CONFIG_MOVES)('quotes again once the config moves only %s', async (_case, move, moved) => {
    const quoteEVMToMiden = jest.fn().mockResolvedValue(undefined);
    Object.assign(epochState, { quoteEVMToMiden });
    renderScreen();
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();

    act(() => publishSnapshot({ ...READY_SNAPSHOT, config: move(READY_SNAPSHOT.config!) }));
    await settle();

    expect(quoteEVMToMiden).toHaveBeenCalledTimes(2);
    expect(quoteEVMToMiden).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceChainId: 11155111,
        evmTokenAddress: '0x00000000000000000000000000000000000000c0',
        midenFaucetId: '0x00000000000000000000000000e2e0',
        minTokenOut: '1500000',
        ...moved
      }),
      EVM_ADDRESS
    );
  });

  // A quote resets the store's deposit state, and a declined one resets the store outright.
  it.each(
    (['signing', 'pending', 'done'] as const).flatMap(status =>
      [...CONFIG_MOVES, NO_MIDEN_USDC].map(([moved, move]) => [status, moved, move] as const)
    )
  )('leaves a %s deposit in place when the config moves only %s', async (status, _moved, move) => {
    const quoteEVMToMiden = jest.fn().mockResolvedValue(undefined);
    Object.assign(epochState, { quoteEVMToMiden });
    renderScreen();
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();
    expect(quoteEVMToMiden).toHaveBeenCalledTimes(1);
    jest.mocked(epochState.reset).mockClear();

    Object.assign(epochState, { status, flow: 'evm-to-miden' });
    act(() => publishSnapshot({ ...READY_SNAPSHOT, config: move(READY_SNAPSHOT.config!) }));
    await settle();

    expect(quoteEVMToMiden).toHaveBeenCalledTimes(1);
    expect(epochState.reset).not.toHaveBeenCalled();
  });

  // The Retry tap re-quotes through the same path, so a failed deposit stays recoverable.
  it.each(CONFIG_MOVES)('quotes again after a failed deposit once the config moves only %s', async (_case, move) => {
    const quoteEVMToMiden = jest.fn().mockResolvedValue(undefined);
    Object.assign(epochState, { quoteEVMToMiden });
    renderScreen();
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();

    Object.assign(epochState, { status: 'failed', flow: 'evm-to-miden' });
    act(() => publishSnapshot({ ...READY_SNAPSHOT, config: move(READY_SNAPSHOT.config!) }));
    await settle();

    expect(quoteEVMToMiden).toHaveBeenCalledTimes(2);
  });

  it('quotes an amount once while the store moves from quoting to quoted', async () => {
    let rerenderScreen = (): void => undefined;
    const quoteEVMToMiden = quoteMovingTheStore(() => rerenderScreen());
    Object.assign(epochState, { quoteEVMToMiden });
    const { rerender } = renderScreen();
    rerenderScreen = () => rerender(depositScreen());

    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();

    expect(epochState.status).toBe('quoted');
    expect(quoteEVMToMiden).toHaveBeenCalledTimes(1);
  });

  /** Holds the tracking row's creation open after the Confirm tap, as a slow write would, until it is written or fails. */
  const holdRowCreation = () => {
    let resolveRow: (id: string) => void = () => undefined;
    let rejectRow: (err: Error) => void = () => undefined;
    jest.mocked(initiateBridgedReceiveTransaction).mockReturnValue(
      new Promise<string>((resolve, reject) => {
        resolveRow = resolve;
        rejectRow = reject;
      })
    );
    return { release: () => resolveRow('bridge-tx'), fail: () => rejectRow(new Error('row failed')) };
  };

  it('fails the admitted Epoch row without solve when the live signer changes', async () => {
    quoteFast();
    renderScreen();
    await reachFastReview();
    const row = holdRowCreation();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
    mockLiveEvmAddress = NEXT_EVM_ADDRESS;

    await act(async () => row.release());
    await settle();

    expect(epochState.executeEVMToMiden).not.toHaveBeenCalled();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith('bridge-tx', 'failed', expect.any(Object));
  });

  it('does not create a bridge row when the live signer already differs', async () => {
    quoteFast();
    renderScreen();
    await reachFastReview();
    mockLiveEvmAddress = NEXT_EVM_ADDRESS;

    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    expect(epochState.executeEVMToMiden).not.toHaveBeenCalled();
  });

  // The store still reads 'quoted' while the row is written, so the status alone cannot tell the deposit has started.
  it.each([...CONFIG_MOVES, NO_MIDEN_USDC].map(([moved, move]) => [moved, move] as const))(
    'leaves a confirmed deposit alone while its row is written and the config moves only %s',
    async (_moved, move) => {
      quoteFast();
      renderScreen();
      await reachFastReview();
      const quotes = jest.mocked(epochState.quoteEVMToMiden).mock.calls.length;
      jest.mocked(epochState.reset).mockClear();
      const row = holdRowCreation();
      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();

      act(() => publishSnapshot({ ...READY_SNAPSHOT, config: move(READY_SNAPSHOT.config!) }));
      await settle();
      expect(epochState.quoteEVMToMiden).toHaveBeenCalledTimes(quotes);
      expect(epochState.reset).not.toHaveBeenCalled();

      row.release();
      await settle();
      expect(epochState.executeEVMToMiden).toHaveBeenCalledTimes(1);
    }
  );

  // Outside an active confirm lock, Back returns cleanly to route and amount steps.
  const goBackTo = async (steps: number) => {
    for (let step = 0; step < steps; step++) {
      fireEvent.click(screen.getByTestId('page-back'));
      await settle();
    }
  };
  const changeRoute = async () => {
    await goBackTo(1);
    fireEvent.click(screen.getByTestId('pick-slow'));
    await settle();
  };

  // The screen keeps the route when the user steps back, so the amount step names what that route delivers.
  it('names the arriving USDC on the amount step by its symbol on the Slow route, as its Review does', async () => {
    renderScreen();
    await reachSlowUsdcReview();

    await goBackTo(2);

    expect(screen.getByTestId('form-arriving')).toHaveTextContent(/^arrives as USDC$/);
  });

  it('names the arriving USDC on the amount step by the testnet label on the Fast route', async () => {
    quoteFast();
    renderScreen();
    await reachFastReview();

    await goBackTo(2);

    expect(screen.getByTestId('form-arriving')).toHaveTextContent(/^arrives as Test Epoch USDC$/);
  });

  it('lets the route change again once a confirm whose row failed has settled', async () => {
    quoteFast();
    renderScreen();
    await reachFastReview();
    jest.mocked(initiateBridgedReceiveTransaction).mockRejectedValue(new Error('row failed'));
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();
    await changeRoute();

    expect(screen.getByTestId('selected-route')).toHaveTextContent('agglayer');
  });

  // While a row is being written, Back stays locked and last-rendered route/token handlers remain refused.
  it.each([
    ['route', () => act(() => mockLastRouteChange('agglayer'))],
    ['token', () => act(() => mockLastTokenSelect('ETH'))]
  ] as const)('keeps a deposit whose row is being written when the %s handler fires', async (_change, triggerStale) => {
    quoteFast();
    renderScreen();
    await reachFastReview();
    jest.mocked(epochState.reset).mockClear();
    const row = holdRowCreation();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(screen.queryByTestId('page-back')).not.toBeInTheDocument();
    triggerStale();
    await settle();
    expect(epochState.reset).not.toHaveBeenCalled();

    row.release();
    await settle();
    expect(epochState.executeEVMToMiden).toHaveBeenCalledTimes(1);
  });

  // The confirmed deposit carries the amount, token and wallet on screen at the tap; none of them may move under it.
  const confirmHeld = async () => {
    quoteFast();
    renderScreen();
    await reachFastReview();
    const row = holdRowCreation();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();
    expect(screen.queryByTestId('page-back')).not.toBeInTheDocument();
    return row;
  };

  it('keeps the amount a deposit was confirmed with while its row is written', async () => {
    const row = await confirmHeld();
    const quotes = jest.mocked(epochState.quoteEVMToMiden).mock.calls.length;

    act(() => mockLastAmountChange('1.5'));
    await settle();

    expect(screen.getByTestId('review-amount')).toHaveTextContent(/^10\.66$/);
    expect(screen.getByTestId('review-output')).toHaveTextContent(/^1\.505$/);
    expect(epochState.quoteEVMToMiden).toHaveBeenCalledTimes(quotes);
    row.release();
    await settle();
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ sourceAmount: '10.6512', outputAmount: '1.505' })
    );
  });

  it('keeps the token a deposit was confirmed with while its row is written', async () => {
    const row = await confirmHeld();

    act(() => mockLastTokenSelect('ETH'));
    await settle();

    // The default snapshot is testnet's and names the EVM USDC, so the form names it by the label.
    expect(screen.getByTestId('review-label')).toHaveTextContent(/^Test Epoch USDC$/);
    row.release();
    await settle();
  });

  it('opens no wallet switch while a confirmed row is written', async () => {
    const row = await confirmHeld();

    act(() => mockLastConnectAnother());
    await settle();

    expect(screen.queryByTestId('connect-another')).not.toBeInTheDocument();
    expect(connectAnother).not.toHaveBeenCalled();
    row.release();
    await settle();
  });

  it('hands a switch drawer already open no wallet change while a confirmed row is written', async () => {
    quoteFast();
    renderScreen();
    fireEvent.click(screen.getByTestId('switch-wallet'));
    await settle();
    await reachFastReview();
    const row = holdRowCreation();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    act(() => mockLastConnectAnother());
    await settle();

    expect(connectAnother).not.toHaveBeenCalled();
    row.release();
    await settle();
  });

  // The lock taken at the tap holds once the row exists: the status page follows, and nothing may reset what it shows.
  const tryEveryInput = async () => {
    act(() => mockLastAmountChange('1.5'));
    act(() => mockLastRouteChange('agglayer'));
    act(() => mockLastOpenTokenDrawer());
    act(() => mockLastTokenSelect('ETH'));
    act(() => mockLastConnectAnother());
    await settle();
  };

  it('refuses every input of a confirmed deposit while its row is written and once it exists', async () => {
    const row = await confirmHeld();
    jest.mocked(epochState.reset).mockClear();

    await tryEveryInput();
    expect(screen.queryByTestId('pick-eth')).not.toBeInTheDocument();
    expect(screen.getByTestId('review-label')).toHaveTextContent(/^Test Epoch USDC$/);

    row.release();
    await settle();
    expect(await screen.findByTestId('deposit-status')).toBeInTheDocument();
    await tryEveryInput();

    expect(screen.queryByTestId('pick-eth')).not.toBeInTheDocument();
    expect(epochState.reset).not.toHaveBeenCalled();
    expect(connectAnother).not.toHaveBeenCalled();
    expect(epochState.executeEVMToMiden).toHaveBeenCalledTimes(1);
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'epoch', sourceSymbol: 'USDC' })
    );
  });

  it.each(['quoted', 'failed'] as const)(
    'quotes nothing over a deposit whose row exists when the config moves, the store reading %s',
    async status => {
      quoteFast();
      renderScreen();
      await reachFastReview();
      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();
      Object.assign(epochState, { status, flow: 'evm-to-miden' });
      const quotes = jest.mocked(epochState.quoteEVMToMiden).mock.calls.length;
      jest.mocked(epochState.reset).mockClear();

      const config = READY_SNAPSHOT.config!;
      const moved = updateMockConfig(config, { allocatorUrl: 'https://moved.test' });
      act(() => publishSnapshot({ ...READY_SNAPSHOT, config: moved }));
      await settle();

      expect(epochState.quoteEVMToMiden).toHaveBeenCalledTimes(quotes);
      expect(epochState.reset).not.toHaveBeenCalled();
    }
  );

  it('closes an open token or wallet drawer at the Confirm tap', async () => {
    quoteFast();
    renderScreen();
    fireEvent.click(screen.getByTestId('open-token-drawer'));
    fireEvent.click(screen.getByTestId('switch-wallet'));
    await settle();
    await reachFastReview();
    const row = holdRowCreation();

    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(screen.queryByTestId('pick-eth')).not.toBeInTheDocument();
    expect(screen.queryByTestId('connect-another')).not.toBeInTheDocument();
    row.release();
    await settle();
  });

  it('creates no second row from a Confirm that lands once the row exists', async () => {
    quoteFast();
    renderScreen();
    await reachFastReview();
    const row = holdRowCreation();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    row.release();
    await settle();
    // A tap on Review as the Navigator leaves it runs the handler Review last rendered with.
    await act(async () => {
      await mockLastReviewConfirm();
    });
    await settle();

    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
  });

  it('switches the wallet outside a confirm', async () => {
    renderScreen();

    fireEvent.click(screen.getByTestId('switch-wallet'));
    await settle();
    fireEvent.click(screen.getByTestId('connect-another'));

    expect(connectAnother).toHaveBeenCalledTimes(1);
  });

  // The quote effect skips whatever moves during a confirm; a confirm that leaves no row must not leave that quote.
  it.each(CONFIG_MOVES)(
    'quotes a move of only %s made while a confirm was out once its row fails',
    async (_case, move, moved) => {
      quoteFast();
      renderScreen();
      await reachFastReview();
      const quotes = jest.mocked(epochState.quoteEVMToMiden).mock.calls.length;
      const row = holdRowCreation();
      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();
      act(() => publishSnapshot({ ...READY_SNAPSHOT, config: move(READY_SNAPSHOT.config!) }));
      await settle();

      row.fail();
      await settle();

      expect(epochState.quoteEVMToMiden).toHaveBeenCalledTimes(quotes + 1);
      expect(epochState.quoteEVMToMiden).toHaveBeenLastCalledWith(
        expect.objectContaining({
          midenFaucetId: '0x00000000000000000000000000e2e0',
          minTokenOut: '1505000',
          ...moved
        }),
        EVM_ADDRESS
      );
    }
  );

  it('resets the store once a confirm whose row fails settles after the config named no Miden USDC', async () => {
    const [, move] = NO_MIDEN_USDC;
    quoteFast();
    const releaseDeposit = jest.fn();
    renderScreen(undefined, undefined, undefined, () => releaseDeposit);
    await reachFastReview();
    const quotes = jest.mocked(epochState.quoteEVMToMiden).mock.calls.length;
    jest.mocked(epochState.reset).mockClear();
    const row = holdRowCreation();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();
    act(() => publishSnapshot({ ...READY_SNAPSHOT, config: move(READY_SNAPSHOT.config!) }));
    await settle();
    expect(epochState.reset).not.toHaveBeenCalled();

    row.fail();
    await settle();

    expect(epochState.reset).toHaveBeenCalledTimes(1);
    expect(epochState.quoteEVMToMiden).toHaveBeenCalledTimes(quotes);
    expect(releaseDeposit).toHaveBeenCalledTimes(1);
  });

  it('quotes nothing more once a confirm whose row is written settles', async () => {
    quoteFast();
    renderScreen();
    await reachFastReview();
    const quotes = jest.mocked(epochState.quoteEVMToMiden).mock.calls.length;

    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(epochState.executeEVMToMiden).toHaveBeenCalledTimes(1);
    expect(epochState.quoteEVMToMiden).toHaveBeenCalledTimes(quotes);
  });

  it("keeps a failed deposit's error on screen and quotes nothing for it on its own", async () => {
    let rerenderScreen = (): void => undefined;
    const quoteEVMToMiden = quoteMovingTheStore(() => rerenderScreen());
    Object.assign(epochState, { quoteEVMToMiden });
    const { rerender } = renderScreen();
    rerenderScreen = () => rerender(depositScreen());
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();
    quoteEVMToMiden.mockClear();

    Object.assign(epochState, { status: 'signing' });
    rerenderScreen();
    await settle();
    Object.assign(epochState, { status: 'failed', error: 'The wallet rejected the deposit.' });
    rerenderScreen();
    await settle();

    expect(quoteEVMToMiden).not.toHaveBeenCalled();
    expect(screen.getByTestId('form-error')).toHaveTextContent('The wallet rejected the deposit.');
  });

  it.each([
    {
      name: 'shows localized guidance when the Fast route did not receive a wallet reply',
      strandedDeposit: undefined,
      expectedKey: 'bridgeWalletReplyUnconfirmed',
      expectedErrorId: 'bridgeWalletReplyUnconfirmed'
    },
    {
      name: 'shows the proved Compact lock when the Fast route did not receive a wallet reply',
      strandedDeposit: { lockId: '1', amount: '1000000', tokenAddress: '0x2222222222222222222222222222222222222222' },
      expectedKey: 'epochDepositLocked',
      expectedErrorId: null
    }
  ])('$name', async ({ strandedDeposit, expectedKey, expectedErrorId }) => {
    let rerenderScreen = (): void => undefined;
    Object.assign(epochState, { quoteEVMToMiden: quoteMovingTheStore(() => rerenderScreen()) });
    const { rerender } = renderScreen();
    rerenderScreen = () => rerender(depositScreen());
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();

    Object.assign(epochState, { status: 'signing' });
    rerenderScreen();
    await settle();
    const error = 'opaque RPC payload fixture';
    Object.assign(epochState, {
      status: 'failed',
      flow: 'evm-to-miden',
      error,
      intent: {
        taskTypeString: 'bridge',
        intentData: {},
        error,
        strandedDeposit,
        nativeFailure: { nativeOrigin: 'request_expired', requestAge: 'over_300s', published: 'confirmed' }
      }
    });
    rerenderScreen();
    await settle();

    const formError = screen.getByTestId('form-error');
    expect(formError).toHaveTextContent(new RegExp('^' + expectedKey + '$'));
    expect(formError).toHaveAttribute('data-error-id', String(expectedErrorId));
  });

  it('shows the USDC balance as loading, not as an error, while the config loads', async () => {
    mockSnapshot = { status: 'loading', config: null, lastFetch: null };
    renderScreen();
    await settle();

    expect(screen.getByTestId('form-balance')).toHaveTextContent('loading');
    expect(screen.getByTestId('form-error')).toBeEmptyDOMElement();
  });

  // The ETH balance names no config value, so neither a loading config nor a moved token touches it.
  const ethReads = () =>
    jest
      .mocked(global.fetch)
      .mock.calls.filter(([, init]) => JSON.parse(String((init as RequestInit).body)).method === 'eth_getBalance')
      .length;

  it('reads the ETH balance while the config loads', async () => {
    mockSnapshot = { status: 'loading', config: null, lastFetch: null };
    renderScreen();
    await settle();

    expect(ethReads()).toBe(1);
  });

  it('does not read the ETH balance again when the config moves the USDC token', async () => {
    renderScreen();
    await settle();
    expect(ethReads()).toBe(1);

    const config = READY_SNAPSHOT.config!;
    const moved = updateMockConfig(config, { evmUsdc: '0x00000000000000000000000000000000000000c1' });
    act(() => publishSnapshot({ ...READY_SNAPSHOT, config: moved }));
    await settle();

    expect(ethReads()).toBe(1);
  });

  it.each<[string, BridgeFeature, () => Promise<void>]>([
    ['Fast', 'fastBridgeIn', () => reachFastReview(false)],
    ['Slow', 'bridgeIn', () => reachReview('set-amount', false)]
  ])('keeps the %s route from Review while %s is unavailable', async (_route, feature, reach) => {
    quoteFast();
    mockAvailability = { [feature]: { state: 'unavailable', reason: 'service-down', detail: 'down' } };
    renderScreen();

    await reach();

    expect(screen.queryByTestId('confirm-deposit')).not.toBeInTheDocument();
  });

  // The fast poll is held only for a greyed-out route card, which the status page never draws.
  it('asks for the fast-poll hold on every step but the status page', async () => {
    mockAvailability = { fastBridgeIn: { state: 'unavailable', reason: 'service-down', detail: 'down' } };
    const lastHold = (feature: BridgeFeature) =>
      mockFeatureAvailability.mock.calls.filter(([called]) => called === feature).at(-1)?.[1];
    renderScreen();

    await reachReview();
    expect(lastHold('fastBridgeIn')).toEqual({ hold: true, chainId: 11155111 });
    expect(lastHold('bridgeIn')).toEqual({ hold: true, chainId: 11155111 });

    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();
    expect(await screen.findByTestId('deposit-status')).toBeInTheDocument();
    expect(lastHold('fastBridgeIn')).toEqual({ hold: false, chainId: 11155111 });
    expect(lastHold('bridgeIn')).toEqual({ hold: false, chainId: 11155111 });
  });

  it('stops the status interval once the compact watch closes', async () => {
    jest.useFakeTimers();
    const poll = jest.fn().mockResolvedValue(undefined);
    Object.assign(epochState, { status: 'pending', flow: 'evm-to-miden', compactWatchClosed: false, poll });
    const view = renderScreen();
    try {
      await act(() => jest.advanceTimersByTimeAsync(3_000));
      expect(poll).toHaveBeenCalledTimes(1);

      epochState.compactWatchClosed = true;
      view.rerender(depositScreen());
      await act(() => jest.advanceTimersByTimeAsync(9_000));

      expect(poll).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      jest.useRealTimers();
    }
  });

  it('starts every case from an idle epoch store', async () => {
    expect(epochState).toMatchObject({ status: 'idle', flow: null, quote: null });
    expect(epochState.quoteEVMToMiden).toBe(idleEpoch.quoteEVMToMiden);
    await expect(epochState.quoteEVMToMiden()).resolves.toBeUndefined();
  });

  it('wires fundFlow step transitions, blocked actions, retries, and closes through runtime routes', async () => {
    const fundFlow: FundFlowTelemetry = {
      reportDeposit: jest.fn(attempt => attempt()),
      enterStep: jest.fn(),
      transitionStep: jest.fn(),
      recordActionWithoutProgress: jest.fn(),
      recordRetry: jest.fn()
    };
    const onClose = jest.fn();
    const releaseDeposit = jest.fn();
    const retainDeposit = jest.fn(() => releaseDeposit);
    quoteFast();
    const view = renderScreen(undefined, fundFlow, onClose, retainDeposit);
    await settle();

    expect(fundFlow.enterStep).toHaveBeenCalledWith('select_amount');

    // Blocked Continue on empty amount emits recordActionWithoutProgress instead of continuing.
    fireEvent.click(screen.getByTestId('continue'));
    expect(fundFlow.recordActionWithoutProgress).toHaveBeenCalledTimes(1);
    expect(fundFlow.transitionStep).not.toHaveBeenCalled();

    // Valid Continue advances to select_route, then Header Back and Mobile Back return cleanly.
    fireEvent.click(screen.getByTestId('set-amount-padded'));
    await settle();
    fireEvent.click(screen.getByTestId('continue'));
    await screen.findByTestId('confirm-route');
    expect(fundFlow.transitionStep).toHaveBeenCalledWith('continue', 'select_route');
    expect(fundFlow.enterStep).toHaveBeenCalledWith('select_route');

    fireEvent.click(screen.getByTestId('page-back'));
    await settle();
    expect(fundFlow.transitionStep).toHaveBeenCalledWith('back', 'select_amount');

    fireEvent.click(screen.getByTestId('continue'));
    await screen.findByTestId('confirm-route');
    act(() => {
      pressMobileBack();
    });
    await settle();
    expect(fundFlow.transitionStep).toHaveBeenLastCalledWith('back', 'select_amount');

    // Advance to Review, trigger Fast retry tap, then succeed into Status and finish Done.
    fireEvent.click(screen.getByTestId('continue'));
    fireEvent.click(await screen.findByTestId('confirm-route'));
    await screen.findByTestId('confirm-deposit');
    expect(fundFlow.transitionStep).toHaveBeenCalledWith('continue', 'review');
    expect(fundFlow.enterStep).toHaveBeenCalledWith('review');

    Object.assign(epochState, { status: 'failed' });
    view.rerender(depositScreen(undefined, EVM_ADDRESS, fundFlow, onClose, retainDeposit));
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    expect(fundFlow.recordRetry).toHaveBeenCalledTimes(1);

    quoteFast();
    view.rerender(depositScreen(undefined, EVM_ADDRESS, fundFlow, onClose, retainDeposit));
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    expect(await screen.findByTestId('deposit-status')).toBeInTheDocument();
    expect(fundFlow.enterStep).toHaveBeenCalledWith('status');
    expect(retainDeposit).toHaveBeenCalledTimes(1);
    expect(releaseDeposit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('status-done'));
    expect(fundFlow.transitionStep).toHaveBeenLastCalledWith('close');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(releaseDeposit).toHaveBeenCalledTimes(1);
    view.unmount();

    // Root Mobile Back on Amount emits close and invokes onClose.
    const secondClose = jest.fn();
    const rootView = renderScreen(undefined, fundFlow, secondClose);
    await settle();
    act(() => {
      pressMobileBack();
    });
    expect(fundFlow.transitionStep).toHaveBeenLastCalledWith('close');
    expect(secondClose).toHaveBeenCalledTimes(1);
    rootView.unmount();
  });

  it.each([
    ['Fast', 'epoch'],
    ['Slow', 'agglayer']
  ] as const)(
    'locks %s Back during row creation, completes to Status, and closes Status via mobile Back',
    async (_label, targetRoute) => {
      const fundFlow: FundFlowTelemetry = {
        reportDeposit: jest.fn(attempt => attempt()),
        enterStep: jest.fn(),
        transitionStep: jest.fn(),
        recordActionWithoutProgress: jest.fn(),
        recordRetry: jest.fn()
      };
      const onClose = jest.fn();
      const releaseDeposit = jest.fn();
      if (targetRoute === 'epoch') quoteFast();
      renderScreen(undefined, fundFlow, onClose, () => releaseDeposit);
      if (targetRoute === 'epoch') await reachFastReview();
      else await reachReview();

      const row = holdRowCreation();
      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();

      expect(screen.queryByTestId('page-back')).not.toBeInTheDocument();
      jest.mocked(fundFlow.transitionStep).mockClear();
      jest.mocked(fundFlow.recordActionWithoutProgress).mockClear();

      let handled = false;
      act(() => {
        handled = pressMobileBack();
      });
      await settle();
      expect(handled).toBe(true);
      expect(fundFlow.recordActionWithoutProgress).toHaveBeenCalledTimes(1);
      expect(fundFlow.transitionStep).not.toHaveBeenCalled();
      expect(screen.getByTestId('confirm-deposit')).toBeInTheDocument();
      expect(releaseDeposit).not.toHaveBeenCalled();

      row.release();
      await settle();

      expect(await screen.findByTestId('deposit-status')).toBeInTheDocument();
      expect(fundFlow.enterStep).toHaveBeenCalledWith('status');
      expect(epochState.executeEVMToMiden).toHaveBeenCalledTimes(targetRoute === 'epoch' ? 1 : 0);
      expect(mockMutateAsync).toHaveBeenCalledTimes(targetRoute === 'agglayer' ? 1 : 0);

      act(() => {
        pressMobileBack();
      });
      expect(fundFlow.transitionStep).toHaveBeenCalledWith('close');
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(releaseDeposit).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['Fast', 'epoch'],
    ['Slow', 'agglayer']
  ] as const)(
    'locks %s Back during row creation and restores Review, quotes, and Back cleanly on failure',
    async (_label, targetRoute) => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const fundFlow: FundFlowTelemetry = {
          reportDeposit: jest.fn(attempt => attempt()),
          enterStep: jest.fn(),
          transitionStep: jest.fn(),
          recordActionWithoutProgress: jest.fn(),
          recordRetry: jest.fn()
        };
        if (targetRoute === 'epoch') quoteFast();
        renderScreen(undefined, fundFlow);
        if (targetRoute === 'epoch') await reachFastReview();
        else await reachReview();

        const quotesBeforeConfirm = jest.mocked(epochState.quoteEVMToMiden).mock.calls.length;
        const row = holdRowCreation();
        fireEvent.click(screen.getByTestId('confirm-deposit'));
        await settle();

        expect(screen.queryByTestId('page-back')).not.toBeInTheDocument();
        let handled = false;
        act(() => {
          handled = pressMobileBack();
        });
        expect(handled).toBe(true);
        expect(fundFlow.recordActionWithoutProgress).toHaveBeenCalled();

        const configMove = CONFIG_MOVES[0];
        if (targetRoute === 'epoch' && configMove) {
          const [, move] = configMove;
          act(() => publishSnapshot({ ...READY_SNAPSHOT, config: move(READY_SNAPSHOT.config!) }));
          await settle();
        }
        expect(epochState.quoteEVMToMiden).toHaveBeenCalledTimes(quotesBeforeConfirm);

        row.fail();
        await settle();

        expect(screen.queryByTestId('deposit-status')).not.toBeInTheDocument();
        expect(screen.queryByTestId('review-error') !== null).toBe(targetRoute === 'agglayer');
        expect(screen.getByTestId('page-back')).toBeInTheDocument();
        expect(epochState.quoteEVMToMiden).toHaveBeenCalledTimes(
          targetRoute === 'epoch' ? quotesBeforeConfirm + 1 : quotesBeforeConfirm
        );

        fireEvent.click(screen.getByTestId('page-back'));
        await screen.findByTestId('confirm-route');
        expect(fundFlow.transitionStep).toHaveBeenCalledWith('back', 'select_route');

        jest.mocked(initiateBridgedReceiveTransaction).mockResolvedValue('bridge-tx');
        fireEvent.click(screen.getByTestId('confirm-route'));
        await screen.findByTestId('confirm-deposit');
        fireEvent.click(screen.getByTestId('confirm-deposit'));
        await settle();
        expect(await screen.findByTestId('deposit-status')).toBeInTheDocument();
      } finally {
        errorSpy.mockRestore();
      }
    }
  );

  it.each(['release', 'fail'] as const)(
    'ignores %s settlement after unmount mid-row-creation without post-unmount state updates',
    async outcome => {
      mockStateSetterProbe.recording = true;
      mockStateSetterProbe.armed = false;
      mockStateSetterProbe.preUnmountCalls = 0;
      mockStateSetterProbe.postUnmountCalls.length = 0;
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const fundFlow: FundFlowTelemetry = {
          reportDeposit: jest.fn(attempt => attempt()),
          enterStep: jest.fn(),
          transitionStep: jest.fn(),
          recordActionWithoutProgress: jest.fn(),
          recordRetry: jest.fn()
        };
        quoteFast();
        const releaseDeposit = jest.fn();
        const view = renderScreen(undefined, fundFlow, undefined, () => releaseDeposit);
        await reachFastReview();

        const row = holdRowCreation();
        fireEvent.click(screen.getByTestId('confirm-deposit'));
        await settle();

        jest.mocked(fundFlow.enterStep).mockClear();
        view.unmount();
        await settle();
        mockStateSetterProbe.armed = true;

        if (outcome === 'release') row.release();
        else row.fail();
        await settle();

        const rowCreationErrors = errorSpy.mock.calls.filter(
          ([msg]) => msg === '[EvmBridgeDepositScreen] bridge row creation failed'
        );
        expect(mockStateSetterProbe.preUnmountCalls).toBeGreaterThan(0);
        expect(mockStateSetterProbe.postUnmountCalls).toEqual([]);
        expect(rowCreationErrors).toHaveLength(outcome === 'fail' ? 1 : 0);
        expect(errorSpy).toHaveBeenCalledTimes(outcome === 'fail' ? 1 : 0);
        expect(fundFlow.enterStep).not.toHaveBeenCalledWith('status');
        expect(releaseDeposit).toHaveBeenCalledTimes(1);
        expect(screen.queryByTestId('deposit-status')).not.toBeInTheDocument();
      } finally {
        mockStateSetterProbe.recording = false;
        mockStateSetterProbe.armed = false;
        mockStateSetterProbe.preUnmountCalls = 0;
        mockStateSetterProbe.postUnmountCalls.length = 0;
        errorSpy.mockRestore();
      }
    }
  );
});

describe('EvmBridgeDepositScreen Slow-route USDC approval', () => {
  const EVM_WALLET = '0x00000000000000000000000000000000000000e1';
  const USDC = '0x00000000000000000000000000000000000000c0';
  const L1_BRIDGE = '0x00000000000000000000000000000000000000b2';
  /** The typed 10.6512 at the 18 decimals the suite gives the configured USDC. */
  const DEPOSIT = 10_651_200_000_000_000_000n;

  /** The allowance the Sepolia read answers with; a null answer is a failed read. */
  const answerAllowance = (allowance: bigint | null) =>
    allowance === null
      ? jest.mocked(readEvmErc20Allowance).mockRejectedValue(new Error('rpc down'))
      : jest.mocked(readEvmErc20Allowance).mockResolvedValue(allowance);

  const confirmSlowUsdcDeposit = async () => {
    render(depositScreen(undefined, EVM_WALLET));
    await reachSlowUsdcReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockMobileBackHandlers.clear();
    mockAvailability = {};
    mockAgglayerChainId = 11155111;
    mockSnapshot = READY_SNAPSHOT;
    mockNativeReown = false;
    answerBalance(FUNDED);
    jest.mocked(initiateBridgedReceiveTransaction).mockResolvedValue('bridge-tx');
    mockMutateAsync.mockReset().mockResolvedValue('0xhash');
    jest.mocked(waitForEvmReceipt).mockReset().mockResolvedValue(undefined);
    jest.mocked(NativeReown.sendTransaction).mockReset().mockResolvedValue({ hash: '0xhash' });
  });

  afterEach(() => {
    Object.assign(epochState, idleEpoch);
    mockNativeReown = false;
  });

  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  it.each([
    ['wagmi', false],
    ['native', true]
  ])('fails the admitted AggLayer row without a %s signature when the live signer changes', async (_wallet, native) => {
    mockNativeReown = native;
    answerAllowance(DEPOSIT);
    const row = deferred<string>();
    jest.mocked(initiateBridgedReceiveTransaction).mockReturnValueOnce(row.promise);
    await confirmSlowUsdcDeposit();
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
    mockLiveEvmAddress = NEXT_EVM_ADDRESS;

    await act(async () => row.resolve('bridge-tx'));
    await settle();

    const signer = native ? NativeReown.sendTransaction : mockMutateAsync;
    expect(signer).not.toHaveBeenCalled();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith('bridge-tx', 'failed', expect.any(Object));
  });

  it('binds the wagmi deposit to the reviewed account', async () => {
    answerAllowance(DEPOSIT);
    await confirmSlowUsdcDeposit();

    expect(mockMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ account: EVM_WALLET, functionName: 'bridgeAsset' })
    );
  });

  it.each([false, true])('shows the second-confirmation wait during the approval receipt (native=%s)', async native => {
    mockNativeReown = native;
    answerAllowance(0n);
    const receipt = deferred<void>();
    const prompt = deferred<string>();
    jest.mocked(waitForEvmReceipt).mockReturnValueOnce(receipt.promise);
    if (native) {
      jest
        .mocked(NativeReown.sendTransaction)
        .mockResolvedValueOnce({ hash: '0xapprove' })
        .mockImplementationOnce(async () => ({ hash: await prompt.promise }));
    } else {
      mockMutateAsync.mockResolvedValueOnce('0xapprove').mockReturnValueOnce(prompt.promise);
    }
    await confirmSlowUsdcDeposit();
    const status = await screen.findByTestId('deposit-status');
    await waitFor(() => expect(status).toHaveAttribute('data-awaiting', 'true'));
    const signer = native ? NativeReown.sendTransaction : mockMutateAsync;
    expect(signer).toHaveBeenCalledTimes(1);
    await act(async () => receipt.resolve(undefined));
    await waitFor(() => expect(signer).toHaveBeenCalledTimes(2));
    expect(status).toHaveAttribute('data-awaiting', 'true');
    await act(async () => prompt.resolve('0xbridge'));
    await waitFor(() => expect(status).toHaveAttribute('data-awaiting', 'false'));
  });

  it.each([false, true].flatMap(native => ['receipt', 'prompt'].map(stage => [native, stage] as const)))(
    'clears the wait on %s signer %s failure',
    async (native, stage) => {
      mockNativeReown = native;
      answerAllowance(0n);
      const receipt = deferred<void>();
      const prompt = deferred<string>();
      jest.mocked(waitForEvmReceipt).mockReturnValueOnce(receipt.promise);
      if (native) {
        jest
          .mocked(NativeReown.sendTransaction)
          .mockResolvedValueOnce({ hash: '0xapprove' })
          .mockImplementationOnce(async () => ({ hash: await prompt.promise }));
      } else {
        mockMutateAsync.mockResolvedValueOnce('0xapprove').mockReturnValueOnce(prompt.promise);
      }
      await confirmSlowUsdcDeposit();
      const status = await screen.findByTestId('deposit-status');
      await waitFor(() => expect(status).toHaveAttribute('data-awaiting', 'true'));
      const signer = native ? NativeReown.sendTransaction : mockMutateAsync;
      if (stage === 'receipt') {
        await act(async () => receipt.reject(new Error('approval receipt failed')));
      } else {
        await act(async () => receipt.resolve(undefined));
        await act(async () => prompt.reject(new Error('second prompt rejected')));
      }
      await waitFor(() => expect(status).toHaveAttribute('data-awaiting', 'false'));
      expect(signer).toHaveBeenCalledTimes(stage === 'receipt' ? 1 : 2);
      expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
        'bridge-tx',
        'failed',
        stage === 'receipt'
          ? failedAt('approve_receipt', 'approval receipt failed')
          : failedAt('wallet_deposit', 'second prompt rejected', undefined, native ? 'native_reown' : 'wagmi')
      );
    }
  );

  it.each([false, true].flatMap(native => ['ETH', 'allowance'].map(route => [native, route] as const)))(
    'keeps a one-prompt route out of the wait (native=%s, route=%s)',
    async (native, route) => {
      mockNativeReown = native;
      answerAllowance(DEPOSIT);
      const prompt = deferred<string>();
      if (native) {
        jest.mocked(NativeReown.sendTransaction).mockImplementationOnce(async () => ({ hash: await prompt.promise }));
      } else {
        mockMutateAsync.mockReturnValueOnce(prompt.promise);
      }
      if (route === 'ETH') {
        render(depositScreen(undefined, EVM_WALLET));
        await reachReview();
        fireEvent.click(screen.getByTestId('confirm-deposit'));
      } else {
        await confirmSlowUsdcDeposit();
      }
      const status = await screen.findByTestId('deposit-status');
      expect(status).toHaveAttribute('data-awaiting', 'false');
      expect(native ? NativeReown.sendTransaction : mockMutateAsync).toHaveBeenCalledTimes(1);
      await act(async () => prompt.resolve('0xbridge'));
    }
  );

  it('does not deposit an Epoch USDC token from another chain through AggLayer', async () => {
    mockAgglayerChainId = 84532;
    render(depositScreen(undefined, EVM_WALLET));
    await reachSlowUsdcReview(false);
    expect(screen.queryByTestId('confirm-deposit')).not.toBeInTheDocument();
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    expect(readEvmErc20Allowance).not.toHaveBeenCalled();
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(NativeReown.sendTransaction).not.toHaveBeenCalled();
  });

  it('reads the allowance the wallet gave the L1 bridge on the USDC, through the Sepolia RPC', async () => {
    answerAllowance(DEPOSIT);

    await confirmSlowUsdcDeposit();

    expect(readEvmErc20Allowance).toHaveBeenCalledTimes(1);
    expect(readEvmErc20Allowance).toHaveBeenCalledWith(USDC, EVM_WALLET, L1_BRIDGE, 11155111);
  });

  it.each([
    ['equal to the deposit', DEPOSIT],
    ['larger than the deposit', DEPOSIT * 2n]
  ])('sends no approval through wagmi when the allowance is %s', async (_name, allowance) => {
    answerAllowance(allowance);

    await confirmSlowUsdcDeposit();

    expect(mockMutateAsync).toHaveBeenCalledTimes(1);
    expect(mockMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 11155111, address: L1_BRIDGE, functionName: 'bridgeAsset', value: 0n })
    );
    // The one receipt is the deposit's.
    expect(waitForEvmReceipt).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['zero', 0n],
    ['one unit short of the deposit', DEPOSIT - 1n]
  ])('approves the exact deposit through wagmi when the allowance is %s', async (_name, allowance) => {
    answerAllowance(allowance);

    await confirmSlowUsdcDeposit();

    expect(mockMutateAsync).toHaveBeenCalledTimes(2);
    expect(mockMutateAsync).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        chainId: 11155111,
        address: USDC,
        functionName: 'approve',
        args: [L1_BRIDGE, DEPOSIT]
      })
    );
    expect(mockMutateAsync).toHaveBeenNthCalledWith(2, expect.objectContaining({ functionName: 'bridgeAsset' }));
    expect(waitForEvmReceipt).toHaveBeenCalledTimes(2);
  });

  it('sends no approval through native Reown when the allowance covers the deposit', async () => {
    mockNativeReown = true;
    answerAllowance(DEPOSIT);

    await confirmSlowUsdcDeposit();

    expect(NativeReown.sendTransaction).toHaveBeenCalledTimes(1);
    expect(NativeReown.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 11155111, from: EVM_WALLET, to: L1_BRIDGE })
    );
    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  it('approves the exact deposit through native Reown when the allowance is short', async () => {
    mockNativeReown = true;
    answerAllowance(DEPOSIT - 1n);

    await confirmSlowUsdcDeposit();

    expect(NativeReown.sendTransaction).toHaveBeenCalledTimes(2);
    // `approve(address,uint256)` on the USDC, for the bridge and the deposit amount.
    expect(NativeReown.sendTransaction).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        chainId: 11155111,
        from: EVM_WALLET,
        to: USDC,
        data: `0x095ea7b3${L1_BRIDGE.slice(2).padStart(64, '0')}${DEPOSIT.toString(16).padStart(64, '0')}`
      })
    );
    expect(NativeReown.sendTransaction).toHaveBeenNthCalledWith(2, expect.objectContaining({ to: L1_BRIDGE }));
  });

  it('reads no allowance for a native ETH deposit', async () => {
    answerAllowance(0n);
    render(depositScreen(undefined, EVM_WALLET));

    await reachReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(readEvmErc20Allowance).not.toHaveBeenCalled();
    expect(mockMutateAsync).toHaveBeenCalledTimes(1);
    expect(mockMutateAsync).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'bridgeAsset' }));
  });

  it('sends nothing and fails the row when the allowance read fails', async () => {
    answerAllowance(null);

    await confirmSlowUsdcDeposit();

    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(NativeReown.sendTransaction).not.toHaveBeenCalled();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      failedAt('precheck_allowance', 'Could not check the USDC allowance the bridge has on Sepolia.')
    );
  });

  it.each([false, true])(
    'fails the row at the approval prompt when the wallet rejects it (native=%s)',
    async native => {
      mockNativeReown = native;
      answerAllowance(0n);
      if (native) jest.mocked(NativeReown.sendTransaction).mockRejectedValueOnce(new Error('approval rejected'));
      else mockMutateAsync.mockRejectedValueOnce(new Error('approval rejected'));

      await confirmSlowUsdcDeposit();

      const signer = native ? NativeReown.sendTransaction : mockMutateAsync;
      expect(signer).toHaveBeenCalledTimes(1);
      expect(signer).toHaveBeenCalledWith(expect.objectContaining(native ? { to: USDC } : { functionName: 'approve' }));
      expect(waitForEvmReceipt).not.toHaveBeenCalled();
      expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
        'bridge-tx',
        'failed',
        failedAt('wallet_approve', 'approval rejected', undefined, native ? 'native_reown' : 'wagmi')
      );
    }
  );

  it.each([
    [false, 'wagmi'],
    [true, 'native_reown']
  ] as const)(
    'records the selected wallet request client when the deposit request fails (%s)',
    async (native, client) => {
      mockNativeReown = native;
      answerAllowance(DEPOSIT);
      const privateText = 'request private-topic-123 for 0x1234 with amount 98.76';
      if (native) jest.mocked(NativeReown.sendTransaction).mockRejectedValueOnce(privateText);
      else mockMutateAsync.mockRejectedValueOnce(privateText);

      await confirmSlowUsdcDeposit();

      expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
        'bridge-tx',
        'failed',
        expect.objectContaining({
          failure: expect.objectContaining({ step: 'wallet_deposit', requestClient: client })
        })
      );
    }
  );

  // The web wallet is moved to the AggLayer chain before its first prompt, so a refused switch prompts for nothing.
  it('fails the row at the session chain when the web wallet refuses the switch', async () => {
    mockSwitchChainAsync.mockRejectedValueOnce(new Error('switch rejected'));
    render(depositScreen(undefined, EVM_WALLET));

    await reachReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(mockSwitchChainAsync).toHaveBeenCalledWith({ chainId: 11155111 });
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      failedAt('precheck_session_chain', 'switch rejected')
    );
  });

  it.each([false, true])('fails the row at the deposit receipt when the deposit reverted (native=%s)', async native => {
    mockNativeReown = native;
    jest.mocked(waitForEvmReceipt).mockRejectedValueOnce(new EvmTransactionRevertedError('Sepolia'));
    render(depositScreen(undefined, EVM_WALLET));

    await reachReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(updateBridgedReceivePhase).toHaveBeenCalledWith('bridge-tx', 'submitting', { evmTxHash: '0xhash' });
    expect(updateBridgedReceivePhase).toHaveBeenLastCalledWith(
      'bridge-tx',
      'failed',
      failedAt('deposit_receipt', 'The Sepolia transaction reverted')
    );
  });

  it.each(
    [false, true].flatMap(native =>
      [new Error('Receipt timeout'), new Error('RPC disconnected')].map(error => [native, error] as const)
    )
  )('keeps a signed deposit submitting when its receipt cannot be read (native=%s, %s)', async (native, error) => {
    mockNativeReown = native;
    jest.mocked(waitForEvmReceipt).mockRejectedValueOnce(error);
    render(depositScreen(undefined, EVM_WALLET));

    await reachReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(updateBridgedReceivePhase).not.toHaveBeenCalledWith('bridge-tx', 'failed', expect.anything());
    expect(updateBridgedReceivePhase).toHaveBeenLastCalledWith('bridge-tx', 'submitting', { evmTxHash: '0xhash' });
  });

  it.each([false, true])(
    'keeps a signed deposit submitting when its delivering write fails (native=%s)',
    async native => {
      mockNativeReown = native;
      jest
        .mocked(updateBridgedReceivePhase)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('storage unavailable'));
      render(depositScreen(undefined, EVM_WALLET));

      await reachReview();
      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();

      expect(updateBridgedReceivePhase).toHaveBeenCalledWith('bridge-tx', 'delivering', { evmTxHash: '0xhash' });
      expect(updateBridgedReceivePhase).not.toHaveBeenCalledWith('bridge-tx', 'failed', expect.anything());
      expect(updateBridgedReceivePhase).toHaveBeenLastCalledWith('bridge-tx', 'submitting', { evmTxHash: '0xhash' });
    }
  );

  it('fails the row at the approval receipt before any deposit is sent', async () => {
    answerAllowance(0n);
    jest.mocked(waitForEvmReceipt).mockRejectedValueOnce(new Error('approval receipt failed'));

    await confirmSlowUsdcDeposit();

    expect(updateBridgedReceivePhase).not.toHaveBeenCalledWith('bridge-tx', 'submitting', expect.anything());
    expect(updateBridgedReceivePhase).toHaveBeenLastCalledWith(
      'bridge-tx',
      'failed',
      failedAt('approve_receipt', 'approval receipt failed')
    );
  });
});

// #1431: an approval never checks the balance, so a deposit above it failed only at the wallet's second prompt.
describe('EvmBridgeDepositScreen holds a deposit to the wallet balance', () => {
  const EVM_WALLET = '0x00000000000000000000000000000000000000e1';
  const L1_BRIDGE = '0x00000000000000000000000000000000000000b2';
  /** The typed 1.5, and the Slow USDC case's 10.6512, at the 18 decimals ETH and this suite's USDC share. */
  const TYPED = 1_500_000_000_000_000_000n;
  const SLOW_DEPOSIT = { USDC: 10_651_200_000_000_000_000n, ETH: TYPED };
  const LABEL = { USDC: 'Test Epoch USDC', ETH: 'ETH' };
  /** The Fast quote's `tokenIn`: what the wallet signs for, more than the 1.505 typed. */
  const FAST_DEPOSIT = 10_651_200_000_000_000_000n;
  const TOKENS = ['USDC', 'ETH'] as const;
  const SLOW_CASES = [false, true].flatMap(native => TOKENS.map(token => [native, token] as const));
  const MALFORMED = ['', ' ', '0', 0, '0x'] as const;
  const answerEthQuantity = (quantity: unknown) => {
    global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      const request: { method?: unknown } = JSON.parse(String(init?.body));
      return {
        json: async () => ({ result: request.method === 'eth_getBalance' ? quantity : word(FUNDED) })
      };
    }) as never;
  };
  const setEpochNativeEth = () => {
    mockEpochTokens = [
      {
        key: 'ETH',
        address: '0x0000000000000000000000000000000000000000',
        chainId: 11155111,
        symbol: 'ETH',
        decimals: 18,
        midenFaucetId: '0x00000000000000000000000000e2e0',
        midenSymbol: 'ETH',
        midenDecimals: 6
      }
    ];
  };
  const useEpochNativeEth = () => {
    mockAgglayerChainId = null;
    setEpochNativeEth();
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockMobileBackHandlers.clear();
    mockAvailability = {};
    mockAgglayerChainId = 11155111;
    mockSnapshot = READY_SNAPSHOT;
    mockTestNetwork = 'testnet';
    mockEvmUsdcSymbol = 'USDC';
    mockNativeReown = false;
    answerBalance(FUNDED);
    // A USDC amount is typed on the Fast route, which quotes it.
    Object.assign(epochState, { quoteEVMToMiden: jest.fn().mockResolvedValue(undefined) });
    jest.mocked(readEvmErc20Allowance).mockResolvedValue(0n);
    jest.mocked(initiateBridgedReceiveTransaction).mockResolvedValue('bridge-tx');
    mockMutateAsync.mockReset().mockResolvedValue('0xhash');
    jest.mocked(waitForEvmReceipt).mockReset().mockResolvedValue(undefined);
    jest.mocked(NativeReown.sendTransaction).mockReset().mockResolvedValue({ hash: '0xhash' });
  });

  afterEach(() => {
    Object.assign(epochState, idleEpoch);
    mockNativeReown = false;
  });

  const quoteForWallet = () => {
    const token = mockEpochTokens?.[0];
    return quoteFast(true, [], {
      evmSourceAddress: EVM_WALLET,
      ...(token ? { evmTokenAddress: token.address } : {})
    });
  };

  const renderWallet = async () => {
    render(depositScreen(undefined, EVM_WALLET));
    await settle();
  };

  const typeAmount = async (token: (typeof TOKENS)[number]) => {
    if (token === 'ETH') {
      fireEvent.click(screen.getByTestId('open-token-drawer'));
      await settle();
      fireEvent.click(screen.getByTestId('pick-eth'));
      await settle();
    }
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();
  };

  /** Continue leads to the route step only from an amount the form accepted. */
  const expectContinueHeld = async () => {
    expect(screen.getByTestId('form-ready')).toHaveTextContent(/^false$/);
    fireEvent.click(screen.getByTestId('continue'));
    await settle();
    expect(screen.queryByTestId('pick-slow')).not.toBeInTheDocument();
  };

  const reachSlowReviewWith = (token: (typeof TOKENS)[number]) =>
    token === 'ETH' ? reachReview() : reachSlowUsdcReview();

  const expectNoPrompt = () => {
    expect(NativeReown.sendTransaction).not.toHaveBeenCalled();
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(mockSwitchChainAsync).not.toHaveBeenCalled();
    expect(readEvmErc20Allowance).not.toHaveBeenCalled();
    // Adding and switching the chain is a wallet prompt too, so the balance is checked first.
    expect(prepareNativeSessionChain).not.toHaveBeenCalled();
  };

  it.each(TOKENS)('holds Continue and says so for an amount above the %s balance', async token => {
    answerBalance(TYPED - 1n);
    await renderWallet();

    await typeAmount(token);

    expect(screen.getByTestId('form-error')).toHaveTextContent(/^amountMustBeLessThanBalance$/);
    await expectContinueHeld();
  });

  it('holds Continue while the USDC balance is still loading', async () => {
    global.fetch = jest.fn(() => new Promise(() => undefined)) as never;
    await renderWallet();

    await typeAmount('USDC');

    // A balance still on its way is no error.
    expect(screen.getByTestId('form-error')).toBeEmptyDOMElement();
    await expectContinueHeld();
  });

  it('holds Continue and shows the read error when the USDC balance cannot be read', async () => {
    answerBalance(null);
    await renderWallet();

    await typeAmount('USDC');

    expect(screen.getByTestId('form-error')).toHaveTextContent(/^rpc down$/);
    await expectContinueHeld();
    expect(screen.getByTestId('form-balance')).toHaveTextContent(/^unavailable$/);
  });

  it.each(MALFORMED)('shows an unavailable ETH balance for malformed getBalance quantity %p', async quantity => {
    answerEthQuantity(quantity);
    await renderWallet();

    await typeAmount('ETH');

    expect(screen.getByTestId('form-balance')).toHaveTextContent(/^unavailable$/);
    expect(screen.getByTestId('form-error')).toHaveTextContent(
      quantity === '0x' ? /\S/ : /^ETH getBalance returned no quantity$/
    );
    await expectContinueHeld();
  });

  it('keeps a valid zero ETH getBalance quantity as a known zero balance', async () => {
    answerEthQuantity('0x0');
    await renderWallet();

    await typeAmount('ETH');

    expect(screen.getByTestId('form-balance')).toHaveTextContent(/^0$/);
    expect(screen.getByTestId('form-error')).toHaveTextContent(/^amountMustBeLessThanBalance$/);
    await expectContinueHeld();
  });

  it.each(MALFORMED)(
    'shows an unavailable Epoch native ETH balance for malformed getBalance quantity %p',
    async quantity => {
      useEpochNativeEth();
      answerEthQuantity(quantity);
      await renderWallet();
      act(() => mockLastTokenSelect({ kind: 'epoch', key: 'ETH' }));
      await settle();
      fireEvent.click(screen.getByTestId('set-amount'));
      await settle();

      expect(screen.getByTestId('form-balance')).toHaveTextContent(/^unavailable$/);
      expect(screen.getByTestId('form-ready')).toHaveTextContent(/^false$/);
      await expectContinueHeld();
    }
  );

  it('keeps a valid zero Epoch native ETH quantity as a known zero balance', async () => {
    useEpochNativeEth();
    answerEthQuantity('0x0');
    await renderWallet();
    act(() => mockLastTokenSelect({ kind: 'epoch', key: 'ETH' }));
    await settle();
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();

    expect(screen.getByTestId('form-balance')).toHaveTextContent(/^0$/);
    expect(screen.getByTestId('form-ready')).toHaveTextContent(/^false$/);
    await expectContinueHeld();
  });

  it('shows the ETH read error, not a loading balance, once the loaded config names no AggLayer chain', async () => {
    mockAgglayerChainId = null;
    mockEpochDepositsListed = false;
    await renderWallet();

    await typeAmount('ETH');

    expect(screen.getByTestId('form-balance')).not.toHaveTextContent('loading');
    expect(screen.getByTestId('form-error')).toHaveTextContent(/^The bridge config names no AggLayer chain\.$/);
    await expectContinueHeld();
  });

  it("shows Circle's USDC read error, not a loading balance, once USDCx settles as unavailable", async () => {
    mockAgglayerChainId = null;
    mockEpochDepositsListed = false;
    mockSnapshot = { ...READY_SNAPSHOT, status: 'loading' };
    mockAvailability = { usdcxDeposit: { state: 'loading' } };
    await renderWallet();
    act(() => mockLastTokenSelect('CIRCLE_USDC'));
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();
    expect(screen.getByTestId('form-balance')).toHaveTextContent(/^loading$/);

    mockAvailability = { usdcxDeposit: { state: 'unavailable', reason: 'not-configured', detail: 'no USDCx' } };
    act(() => publishSnapshot({ ...READY_SNAPSHOT }));
    await settle();

    expect(screen.getByTestId('form-balance')).not.toHaveTextContent('loading');
    expect(screen.getByTestId('form-error')).toHaveTextContent(/^The bridge config names no USDCx source\.$/);
    await expectContinueHeld();
  });

  it.each(TOKENS)('continues with an amount equal to the %s balance', async token => {
    answerBalance(TYPED);
    await renderWallet();

    await typeAmount(token);

    expect(screen.getByTestId('form-ready')).toHaveTextContent(/^true$/);
    expect(screen.getByTestId('form-error')).toBeEmptyDOMElement();
    fireEvent.click(screen.getByTestId('continue'));
    expect(await screen.findByTestId('pick-slow')).toBeInTheDocument();
  });

  it.each(SLOW_CASES)(
    'raises no prompt and fails the row with no answer when the balance falls under a Slow deposit before Confirm (native=%s, %s)',
    async (native, token) => {
      mockNativeReown = native;
      await renderWallet();
      await reachSlowReviewWith(token);
      answerBalance(SLOW_DEPOSIT[token] - 1n);

      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();

      expectNoPrompt();
      expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
        'bridge-tx',
        'failed',
        failedAt(
          'precheck_balance',
          balanceTooLow(token === 'ETH' ? '1.4999' : '10.6511', LABEL[token]),
          'bridgeDepositBalanceTooLow'
        )
      );
      expect(reportedEvmError()).toBe('none');
    }
  );

  it.each(TOKENS)(
    'raises no prompt and fails the row when the %s balance cannot be re-read at Confirm',
    async token => {
      await renderWallet();
      await reachSlowReviewWith(token);
      answerBalance(null);

      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();

      expectNoPrompt();
      expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
        'bridge-tx',
        'failed',
        failedAt(
          'precheck_balance',
          `bridgeDepositBalanceReadFailed ${JSON.stringify({ token: LABEL[token], network: 'Sepolia' })}`,
          'bridgeDepositBalanceReadFailed'
        )
      );
    }
  );

  it.each(MALFORMED)('reports a Slow ETH read failure for malformed Confirm quantity %p', async quantity => {
    await renderWallet();
    await reachReview();
    answerEthQuantity(quantity);

    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expectNoPrompt();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      failedAt(
        'precheck_balance',
        `bridgeDepositBalanceReadFailed ${JSON.stringify({ token: LABEL.ETH, network: 'Sepolia' })}`,
        'bridgeDepositBalanceReadFailed'
      )
    );
  });

  it('reports a zero balance for a valid zero ETH quantity at Slow Confirm', async () => {
    await renderWallet();
    await reachReview();
    answerEthQuantity('0x0');

    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expectNoPrompt();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      failedAt('precheck_balance', balanceTooLow('0', LABEL.ETH), 'bridgeDepositBalanceTooLow')
    );
  });

  it.each(SLOW_CASES)(
    'sends a Slow deposit equal to the balance to the L1 bridge (native=%s, %s)',
    async (native, token) => {
      mockNativeReown = native;
      answerBalance(SLOW_DEPOSIT[token]);
      await renderWallet();
      await reachSlowReviewWith(token);

      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();

      const signer = native ? NativeReown.sendTransaction : mockMutateAsync;
      const bridgeCall = native ? { to: L1_BRIDGE } : { functionName: 'bridgeAsset' };
      expect(signer).toHaveBeenLastCalledWith(expect.objectContaining(bridgeCall));
      expect(updateBridgedReceivePhase).not.toHaveBeenCalledWith('bridge-tx', 'failed', expect.anything());
    }
  );

  it('keeps the Fast route from Review while its quoted deposit is above the balance', async () => {
    quoteForWallet();
    // Covers the 1.505 typed, not the quote's 10.6512.
    answerBalance(FAST_DEPOSIT - 1n);
    await renderWallet();

    await reachFastReview(false);
    await settle();

    expect(screen.queryByTestId('confirm-deposit')).not.toBeInTheDocument();
  });

  // The Review's deposit rounds up and the balance rounds down, so the two figures never read as equal.
  const ABOVE_BALANCE = `fastQuoteAboveBalanceNotice ${JSON.stringify({
    deposit: '10.66',
    balance: '10.65',
    token: LABEL.USDC
  })}`;

  const reachFastRoute = async (amountButton = 'set-amount-padded') => {
    fireEvent.click(screen.getByTestId(amountButton));
    await settle();
    fireEvent.click(screen.getByTestId('continue'));
    await screen.findByTestId('confirm-route');
  };

  it('says why Confirm is held while the Fast deposit is above a balance the typed amount fits', async () => {
    quoteForWallet();
    answerBalance(FAST_DEPOSIT - 1n);
    await renderWallet();

    await reachFastRoute();

    expect(screen.getByTestId('route-notice').textContent).toBe(ABOVE_BALANCE);
    expect(screen.getByTestId('confirm-route')).toBeDisabled();
  });

  it('shows no balance notice for a Fast quote the balance covers', async () => {
    quoteForWallet();
    answerBalance(FAST_DEPOSIT);
    await renderWallet();

    await reachFastRoute();

    expect(screen.getByTestId('route-notice')).toBeEmptyDOMElement();
    expect(screen.getByTestId('confirm-route')).toBeEnabled();
  });

  it.each<[string, () => void, string]>([
    ['still loading', () => Object.assign(epochState, { status: 'quoting' }), 'set-amount-padded'],
    // 1.5 asks for 1500000 faucet units; the quote is for 1505000.
    ['for another amount', () => undefined, 'set-amount']
  ])('shows no balance notice for a Fast quote %s', async (_case, stale, amountButton) => {
    quoteForWallet();
    stale();
    answerBalance(FAST_DEPOSIT - 1n);
    await renderWallet();

    await reachFastRoute(amountButton);

    expect(screen.getByTestId('route-notice')).toBeEmptyDOMElement();
    expect(screen.getByTestId('confirm-route')).toBeDisabled();
  });

  it.each<[string, () => void, string]>([
    ['is pending', () => (global.fetch = jest.fn(() => new Promise(() => undefined)) as never), 'loading'],
    ['failed', () => answerBalance(null), 'rpc down']
  ])('says on the Fast route step why Confirm is held while the USDC balance read %s', async (_case, read, notice) => {
    quoteForWallet();
    answerBalance(FAST_DEPOSIT - 1n);
    const { rerender } = render(depositScreen(undefined, EVM_WALLET));
    await settle();
    await reachFastRoute();
    expect(screen.getByTestId('route-notice').textContent).toBe(ABOVE_BALANCE);

    // Another wallet, whose balance read has not landed or failed.
    read();
    rerender(depositScreen(undefined, '0x00000000000000000000000000000000000000e2'));
    await settle();

    expect(screen.getByTestId('route-notice').textContent).toBe(notice);
    expect(screen.getByTestId('confirm-route')).toBeDisabled();
  });

  it.each([false, true])(
    'starts no Fast deposit and fails the row with no answer when the balance falls under its quote before Confirm (native=%s)',
    async native => {
      mockNativeReown = native;
      quoteForWallet();
      await renderWallet();
      await reachFastReview();
      answerBalance(FAST_DEPOSIT - 1n);

      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();

      expect(epochState.executeEVMToMiden).not.toHaveBeenCalled();
      expect(prepareNativeSessionChain).not.toHaveBeenCalled();
      expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
        'bridge-tx',
        'failed',
        failedAt('precheck_balance', balanceTooLow('10.6511', LABEL.USDC), 'bridgeDepositBalanceTooLow')
      );
      expect(reportedEvmError()).toBe('none');
    }
  );

  it('starts a Fast deposit whose quote equals the balance', async () => {
    quoteForWallet();
    answerBalance(FAST_DEPOSIT);
    await renderWallet();
    await reachFastReview();

    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(epochState.executeEVMToMiden).toHaveBeenCalledWith('bridge-tx');
  });

  const FAST_NATIVE_MALFORMED = [false, true].flatMap(native => MALFORMED.map(quantity => ({ native, quantity })));
  it.each(FAST_NATIVE_MALFORMED)(
    'reports a Fast-native Confirm read failure for malformed quantity $quantity (native=$native)',
    async ({ native, quantity }) => {
      useEpochNativeEth();
      mockNativeReown = native;
      quoteForWallet();
      answerBalance(FUNDED);
      await renderWallet();
      act(() => mockLastTokenSelect({ kind: 'epoch', key: 'ETH' }));
      await settle();
      await reachFastReview();
      answerEthQuantity(quantity);

      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();

      expectNoPrompt();
      expect(epochState.executeEVMToMiden).not.toHaveBeenCalled();
      expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
        'bridge-tx',
        'failed',
        failedAt(
          'precheck_balance',
          `bridgeDepositBalanceReadFailed ${JSON.stringify({ token: LABEL.ETH, network: 'Sepolia' })}`,
          'bridgeDepositBalanceReadFailed'
        )
      );
    }
  );

  it.each([false, true])('keeps valid zero as a Fast-native insufficient balance (native=%s)', async native => {
    useEpochNativeEth();
    mockNativeReown = native;
    quoteForWallet();
    answerBalance(FUNDED);
    await renderWallet();
    act(() => mockLastTokenSelect({ kind: 'epoch', key: 'ETH' }));
    await settle();
    await reachFastReview();
    answerEthQuantity('0x0');

    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expectNoPrompt();
    expect(epochState.executeEVMToMiden).not.toHaveBeenCalled();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      failedAt('precheck_balance', balanceTooLow('0', LABEL.ETH), 'bridgeDepositBalanceTooLow')
    );
  });

  it.each(MALFORMED)(
    'holds Continue on the shared ETH-plus-Epoch Fast route for malformed quantity %p',
    async quantity => {
      mockAgglayerChainId = 11155111;
      setEpochNativeEth();
      quoteForWallet();
      answerEthQuantity(quantity);
      await renderWallet();
      act(() => mockLastTokenSelect({ kind: 'epoch', key: 'ETH' }));
      await settle();
      fireEvent.click(screen.getByTestId('set-amount-padded'));
      await settle();

      expect(screen.getByTestId('form-balance')).toHaveTextContent(/^unavailable$/);
      expect(screen.getByTestId('form-ready')).toHaveTextContent(/^false$/);
      await expectContinueHeld();
    }
  );

  it('keeps a valid zero as a known balance on the shared ETH-plus-Epoch Fast route', async () => {
    mockAgglayerChainId = 11155111;
    setEpochNativeEth();
    quoteForWallet();
    answerEthQuantity('0x0');
    await renderWallet();
    act(() => mockLastTokenSelect({ kind: 'epoch', key: 'ETH' }));
    await settle();
    fireEvent.click(screen.getByTestId('set-amount-padded'));
    await settle();

    expect(screen.getByTestId('form-balance')).toHaveTextContent(/^0$/);
    expect(screen.getByTestId('form-ready')).toHaveTextContent(/^false$/);
    await expectContinueHeld();
  });

  const SHARED_FAST_MALFORMED = [false, true].flatMap(native => MALFORMED.map(quantity => ({ native, quantity })));
  it.each(SHARED_FAST_MALFORMED)(
    'reports a shared ETH-plus-Epoch Fast Confirm read failure for malformed quantity $quantity (native=$native)',
    async ({ native, quantity }) => {
      mockAgglayerChainId = 11155111;
      setEpochNativeEth();
      mockNativeReown = native;
      quoteForWallet();
      answerBalance(FUNDED);
      await renderWallet();
      act(() => mockLastTokenSelect({ kind: 'epoch', key: 'ETH' }));
      await settle();
      await reachFastReview();
      answerEthQuantity(quantity);

      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();

      expectNoPrompt();
      expect(epochState.executeEVMToMiden).not.toHaveBeenCalled();
      expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
        'bridge-tx',
        'failed',
        failedAt(
          'precheck_balance',
          `bridgeDepositBalanceReadFailed ${JSON.stringify({ token: LABEL.ETH, network: 'Sepolia' })}`,
          'bridgeDepositBalanceReadFailed'
        )
      );
    }
  );

  it.each([false, true])(
    'keeps valid zero as a shared ETH-plus-Epoch Fast insufficient balance (native=%s)',
    async native => {
      mockAgglayerChainId = 11155111;
      setEpochNativeEth();
      mockNativeReown = native;
      quoteForWallet();
      answerBalance(FUNDED);
      await renderWallet();
      act(() => mockLastTokenSelect({ kind: 'epoch', key: 'ETH' }));
      await settle();
      await reachFastReview();
      answerEthQuantity('0x0');

      fireEvent.click(screen.getByTestId('confirm-deposit'));
      await settle();

      expectNoPrompt();
      expect(epochState.executeEVMToMiden).not.toHaveBeenCalled();
      expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
        'bridge-tx',
        'failed',
        failedAt('precheck_balance', balanceTooLow('0', LABEL.ETH), 'bridgeDepositBalanceTooLow')
      );
    }
  );

  // Every request is accepted and never answered: a fetch settles only when its signal aborts, as a real one does.
  describe('over an RPC that never answers', () => {
    const READ_BOUND_MS = 15_000;
    const TIMED_OUT = `Request timed out after ${READ_BOUND_MS} ms`;

    const stallRpc = () => {
      global.fetch = jest.fn(
        (_url: string, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            const signal = init?.signal;
            if (signal) signal.addEventListener('abort', () => reject(signal.reason));
          })
      ) as never;
    };
    const advance = (ms: number) =>
      act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });

    // Circle's USDC is offered only where the config names a USDCx deposit route; the Fast pair stays as it was.
    const offerCircleUsdc = () => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      const config = READY_SNAPSHOT.config;
      mockSnapshot = {
        ...READY_SNAPSHOT,
        config: config && {
          ...config,
          supportedEvmChains: { ...TEST_BRIDGE_CONFIG.supportedEvmChains, ...config.supportedEvmChains }
        }
      };
    };

    afterEach(() => {
      jest.useRealTimers();
      mockBridgeSnapshot = undefined;
    });

    it.each<{ token: string; setup: () => void; pick: DepositToken | null; reads: number }>([
      { token: 'ETH', setup: () => undefined, pick: 'ETH', reads: 1 },
      { token: "Circle's USDC", setup: offerCircleUsdc, pick: 'CIRCLE_USDC', reads: 1 },
      // Its getBalance, then the balanceOf it falls back to.
      { token: "the bridge's USDC", setup: () => undefined, pick: null, reads: 2 }
    ])(
      'shows $token as loading, then its read error, and holds Continue throughout',
      async ({ setup, pick, reads }) => {
        jest.useFakeTimers();
        stallRpc();
        setup();
        render(depositScreen(undefined, EVM_WALLET));
        await advance(0);
        if (pick) act(() => mockLastTokenSelect(pick));
        fireEvent.click(screen.getByTestId('set-amount'));
        await advance(0);

        const expectHeld = async () => {
          expect(screen.getByTestId('form-ready')).toHaveTextContent(/^false$/);
          fireEvent.click(screen.getByTestId('continue'));
          await advance(0);
          expect(screen.queryByTestId('confirm-route')).not.toBeInTheDocument();
          expect(screen.queryByTestId('usdcx-confirm-route')).not.toBeInTheDocument();
        };
        expect(screen.getByTestId('form-balance')).toHaveTextContent(/^loading$/);
        expect(screen.getByTestId('form-error')).toBeEmptyDOMElement();
        await expectHeld();

        await advance(reads * READ_BOUND_MS - 1);
        expect(screen.getByTestId('form-balance')).toHaveTextContent(/^loading$/);
        expect(screen.getByTestId('form-error')).toBeEmptyDOMElement();

        await advance(1);
        expect(screen.getByTestId('form-error')).toHaveTextContent(TIMED_OUT);
        expect(screen.getByTestId('form-balance')).not.toHaveTextContent('loading');
        await expectHeld();
      }
    );

    it.each<{ route: string; token: 'USDC' | 'ETH'; setup: () => void; reach: () => Promise<void>; reads: number }>([
      { route: 'Fast', token: 'USDC' as const, setup: quoteForWallet, reach: () => reachFastReview(), reads: 2 },
      { route: 'Slow', token: 'ETH' as const, setup: () => undefined, reach: () => reachReview(), reads: 1 },
      { route: 'Slow', token: 'USDC' as const, setup: () => undefined, reach: () => reachSlowUsdcReview(), reads: 2 }
    ])(
      'fails a $route $token row with the RPC timeout once the re-read at Confirm times out, and opens no prompt',
      async ({ token, setup, reach, reads }) => {
        setup();
        await renderWallet();
        await reach();
        jest.useFakeTimers();
        stallRpc();

        fireEvent.click(screen.getByTestId('confirm-deposit'));
        await advance(reads * READ_BOUND_MS - 1);
        expect(updateBridgedReceivePhase).not.toHaveBeenCalledWith('bridge-tx', 'failed', expect.anything());

        await advance(1);
        expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
          'bridge-tx',
          'failed',
          failedAt(
            'precheck_balance',
            `bridgeDepositBalanceReadFailed ${JSON.stringify({ token: LABEL[token], network: 'Sepolia' })}`,
            'bridgeDepositBalanceReadFailed'
          )
        );
        expect(reportedEvmError()).toBe('timeout');
        expectNoPrompt();
        expect(epochState.executeEVMToMiden).not.toHaveBeenCalled();
      }
    );
  });
});

describe('EvmBridgeDepositScreen native session chain', () => {
  const EVM_WALLET = '0x00000000000000000000000000000000000000e1';
  const SEPOLIA = 11155111;
  const BASE_SEPOLIA = 84532;

  /** The native session did not approve Sepolia, and the add-and-switch attempt did not change that. */
  const refuseSepolia = () =>
    jest
      .mocked(prepareNativeSessionChain)
      .mockRejectedValueOnce(new NativeSessionChainNotApprovedError(SEPOLIA, 'Sepolia'));
  const chainNotApproved = (network: string) => `evmChainNotApproved ${JSON.stringify({ network })}`;

  beforeEach(() => {
    jest.clearAllMocks();
    mockMobileBackHandlers.clear();
    mockAvailability = {};
    mockAgglayerChainId = SEPOLIA;
    mockSnapshot = READY_SNAPSHOT;
    mockNativeReown = true;
    jest.mocked(initiateBridgedReceiveTransaction).mockResolvedValue('bridge-tx');
    jest.mocked(readEvmErc20Allowance).mockResolvedValue(0n);
    jest.mocked(NativeReown.sendTransaction).mockResolvedValue({ hash: '0xhash' });
    answerBalance(FUNDED);
  });

  afterEach(() => {
    Object.assign(epochState, idleEpoch);
    mockNativeReown = false;
  });

  it('fails a Slow ETH deposit with the reconnect message and opens no wallet prompt', async () => {
    refuseSepolia();
    render(depositScreen(undefined, EVM_WALLET));

    await reachReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(prepareNativeSessionChain).toHaveBeenCalledWith(SEPOLIA);
    expect(NativeReown.sendTransaction).not.toHaveBeenCalled();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      failedAt('precheck_session_chain', chainNotApproved('Sepolia'), 'evmChainNotApproved')
    );
    expect(await screen.findByTestId('deposit-status')).toBeInTheDocument();
  });

  it('fails a Slow USDC deposit with the reconnect message before the approval prompt', async () => {
    refuseSepolia();
    render(depositScreen(undefined, EVM_WALLET));

    await reachSlowUsdcReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(readEvmErc20Allowance).not.toHaveBeenCalled();
    expect(NativeReown.sendTransaction).not.toHaveBeenCalled();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      failedAt('precheck_session_chain', chainNotApproved('Sepolia'), 'evmChainNotApproved')
    );
  });

  it('fails a Fast deposit with the reconnect message and never starts the Epoch SDK', async () => {
    refuseSepolia();
    quoteFast(true, [], { evmSourceAddress: EVM_WALLET });
    render(depositScreen(undefined, EVM_WALLET));

    await reachFastReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(prepareNativeSessionChain).toHaveBeenCalledWith(SEPOLIA);
    expect(epochState.executeEVMToMiden).not.toHaveBeenCalled();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      failedAt('precheck_session_chain', chainNotApproved('Sepolia'), 'evmChainNotApproved')
    );
    expect(await screen.findByTestId('deposit-status')).toBeInTheDocument();
  });

  it('starts the Fast deposit once the session approved Sepolia', async () => {
    quoteFast(true, [], { evmSourceAddress: EVM_WALLET });
    render(depositScreen(undefined, EVM_WALLET));

    await reachFastReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(prepareNativeSessionChain).toHaveBeenCalledWith(SEPOLIA);
    expect(epochState.executeEVMToMiden).toHaveBeenCalledWith('bridge-tx');
    expect(updateBridgedReceivePhase).not.toHaveBeenCalledWith('bridge-tx', 'failed', expect.anything());
  });

  // The remote config names each route's chain, so the check follows it rather than Sepolia.
  it('checks the AggLayer chain the config names before a Slow deposit', async () => {
    mockAgglayerChainId = BASE_SEPOLIA;
    jest
      .mocked(prepareNativeSessionChain)
      .mockRejectedValueOnce(new NativeSessionChainNotApprovedError(BASE_SEPOLIA, 'Base Sepolia'));
    render(depositScreen(undefined, EVM_WALLET));

    await reachReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(prepareNativeSessionChain).toHaveBeenCalledWith(BASE_SEPOLIA);
    expect(NativeReown.sendTransaction).not.toHaveBeenCalled();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      failedAt('precheck_session_chain', chainNotApproved('Base Sepolia'), 'evmChainNotApproved')
    );
  });

  it('checks the chain the config names for the Fast USDC before a Fast deposit', async () => {
    mockSnapshot = { ...READY_SNAPSHOT, config: updateMockConfig(READY_SNAPSHOT.config!, { chainId: BASE_SEPOLIA }) };
    quoteFast(true, [], { evmSourceAddress: EVM_WALLET, sourceChainId: BASE_SEPOLIA });
    render(depositScreen(undefined, EVM_WALLET));

    await reachFastReview();
    fireEvent.click(screen.getByTestId('confirm-deposit'));
    await settle();

    expect(prepareNativeSessionChain).toHaveBeenCalledWith(BASE_SEPOLIA);
    expect(epochState.executeEVMToMiden).toHaveBeenCalledWith('bridge-tx');
  });
});

describe('EvmBridgeDepositScreen names the network', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMobileBackHandlers.clear();
    answerBalance(FUNDED);
  });

  // The shell's banner names the network on every step of this flow, review included (the
  // registry in NetworkModeBanner.registry.test.ts points here).
  it('shows the banner on amount entry, route choice and review', async () => {
    renderScreen();

    expect(screen.getByTestId('set-amount')).toBeInTheDocument();
    expect(screen.getByTestId('network-mode-banner')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('open-token-drawer'));
    await settle();
    fireEvent.click(screen.getByTestId('pick-eth'));
    await settle();
    fireEvent.click(screen.getByTestId('set-amount'));
    await settle();
    fireEvent.click(screen.getByTestId('continue'));
    await settle();

    expect(await screen.findByTestId('pick-slow')).toBeInTheDocument();
    expect(screen.getByTestId('network-mode-banner')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('pick-slow'));
    await settle();
    fireEvent.click(screen.getByTestId('confirm-route'));
    await settle();

    expect(await screen.findByTestId('confirm-deposit')).toBeInTheDocument();
    expect(screen.getByTestId('network-mode-banner')).toBeInTheDocument();
  });
});

const mockReportUserVisibleError = jest.fn();
jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual('lib/telemetry/user-visible-error'),
  reportUserVisibleError: (...args: unknown[]) => mockReportUserVisibleError(...args)
}));

const expectErrorAfterDwell = async (id: string, surface: string, diagnostics?: unknown) => {
  const expected = diagnostics === undefined ? [[id, surface]] : [[id, surface, diagnostics]];
  await act(async () => {
    jest.advanceTimersByTime(999);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual(expected);
  await act(async () => {
    jest.advanceTimersByTime(1000);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual(expected);
};

let mockRealBridgeDisplays = false;
let mockLiveBridgeRow: ITransaction | undefined;
const mockLiveBridgeListeners = new Set<() => void>();
jest.mock('screens/generating-transaction/useTransactionRow', () => ({
  useTransactionRow: () => {
    const { useSyncExternalStore } = jest.requireActual<typeof import('react')>('react');
    const row = useSyncExternalStore(
      (listener: () => void) => {
        mockLiveBridgeListeners.add(listener);
        return () => {
          mockLiveBridgeListeners.delete(listener);
        };
      },
      () => mockLiveBridgeRow
    );
    return { row, loaded: true };
  }
}));
jest.mock('app/hooks/useMidenFaucetId', () => ({ __esModule: true, default: () => 'synthetic-native' }));
let mockTokenPrices: TokenPrices = {};
// The symbols whose USD market the feed has not yet ruled out at both providers.
const mockPendingUsdMarkets = new Set<string>();
jest.mock('lib/prices/feed', () => ({
  ...jest.requireActual<typeof import('lib/prices/feed')>('lib/prices/feed'),
  usdMarketPending: (symbol: string | undefined) => symbol !== undefined && mockPendingUsdMarkets.has(symbol)
}));
// The price symbol each delivery faucet is quoted under; any other faucet has none.
const mockPriceSymbols = new Map<string, string>();
jest.mock('lib/miden/swap/tokens', () => ({
  ...jest.requireActual<typeof import('lib/miden/swap/tokens')>('lib/miden/swap/tokens'),
  priceSymbolFor: (faucetId: string) => mockPriceSymbols.get(faucetId)
}));
jest.mock('lib/store', () => ({
  useWalletStore: <T,>(selector: (state: { assetsMetadata: Record<string, never>; tokenPrices: TokenPrices }) => T) =>
    selector({ assetsMetadata: {}, tokenPrices: mockTokenPrices })
}));
jest.mock('./UsdcxDepositSteps', () => ({ UsdcxDepositSteps: () => null }));
jest.mock('./UsdcxExecuteAction', () => ({ UsdcxExecuteAction: () => null }));
jest.mock('lib/mobile/useHideNavbarWhileOpen', () => ({ useHideNavbarWhileOpen: jest.fn() }));
jest.mock('components/NetworkModeSheet', () => ({ NetworkModeSheet: () => null }));

const publishLiveBridgeRow = (row: ITransaction) => {
  mockLiveBridgeRow = row;
  mockLiveBridgeListeners.forEach(listener => listener());
};
const observeBridgeWrites = () => {
  jest.mocked(initiateBridgedReceiveTransaction).mockImplementation(async input => {
    publishLiveBridgeRow({
      id: 'bridge-tx',
      type: 'bridged-receive',
      accountId: input.accountId,
      amount: input.amount,
      faucetId: input.faucetId,
      status: ITransactionStatus.Queued,
      initiatedAt: 1,
      displayMessage: 'Bridging in',
      displayIcon: 'DEFAULT',
      extraInputs: { ...input, phase: 'submitting' }
    });
    return 'bridge-tx';
  });
  jest.mocked(updateBridgedReceivePhase).mockImplementation(async (_id, phase, update) => {
    if (mockLiveBridgeRow)
      publishLiveBridgeRow({
        ...mockLiveBridgeRow,
        extraInputs: { ...mockLiveBridgeRow.extraInputs, ...update, phase }
      });
  });
};
const flushBridgePromises = () =>
  act(async () => {
    for (let tick = 0; tick < 40; tick++) await Promise.resolve();
  });

describe('user-visible bridge deposit producers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMobileBackHandlers.clear();
    mockRealBridgeDisplays = true;
    mockGetChain = (_chainId: number) => ({ rpcUrl: 'https://rpc.test', name: 'Sepolia' });
    mockFormGuardFrames = [];
    mockReviewGuardFrames = [];
    mockRestoreHeldFetch = undefined;
    mockBalanceEncodingFailure = false;
    mockLiveBridgeRow = undefined;
    mockAvailability = {};
    mockBridgeSnapshot = undefined;
    mockAgglayerChainId = 11155111;
    mockSnapshot = READY_SNAPSHOT;
    mockNativeReown = false;
    mockWebProviderConnected = true;
    mockReadErc20Holdings = async () => mockHeldErc20s;
    mockLastCircleBalance = undefined;
    mockLastCircleBalanceValue = undefined;
    mockLastCircleLoading = undefined;
    Object.assign(epochState, idleEpoch);
    Object.assign(epochState, { quoteEVMToMiden: jest.fn().mockResolvedValue(undefined) });
    answerBalance(FUNDED);
    jest.mocked(initiateBridgedReceiveTransaction).mockReset().mockResolvedValue('bridge-tx');
    jest.mocked(updateBridgedReceivePhase).mockReset().mockResolvedValue(undefined);
    jest.mocked(readEvmErc20Allowance).mockResolvedValue(0n);
  });
  afterEach(() => {
    mockRestoreHeldFetch?.();
    jest.useRealTimers();
    mockRealBridgeDisplays = false;
    mockGetChain = (_chainId: number) => ({ rpcUrl: 'https://rpc.test', name: 'Sepolia' });
    mockFormGuardFrames = [];
    mockReviewGuardFrames = [];
    mockBalanceEncodingFailure = false;
    mockBridgeInCapUsd = null;
    mockTokenPrices = {};
    mockPendingUsdMarkets.clear();
    mockPriceSymbols.clear();
    mockDepositTokens = [];
    mockTokenApiUrl = undefined;
    mockHeldErc20s = [];
    mockReadErc20Holdings = async () => mockHeldErc20s;
    mockLastCircleBalance = undefined;
    mockLastCircleBalanceValue = undefined;
    mockLastCircleLoading = undefined;
    mockLiveBridgeRow = undefined;
    mockBridgeSnapshot = undefined;
    Object.assign(epochState, idleEpoch);
    mockNativeReown = false;
    mockWebProviderConnected = true;
    jest.mocked(initiateBridgedReceiveTransaction).mockReset().mockResolvedValue('bridge-tx');
    jest.mocked(updateBridgedReceivePhase).mockReset().mockResolvedValue(undefined);
  });
  const realSlowReview = async () => {
    renderScreen();
    await settle();
    fireEvent.click(screen.getByTestId('send-token-selector'));
    await settle();
    fireEvent.click(screen.getByTestId('pick-eth'));
    await settle();
    fireEvent.change(screen.getByTestId('send-amount-input'), { target: { value: '1.5' } });
    await settle();
    fireEvent.click(screen.getByTestId('send-amount-confirm'));
    await settle();
    fireEvent.click(screen.getByTestId('pick-slow'));
    await settle();
    fireEvent.click(screen.getByTestId('confirm-route'));
    await settle();
    expect(screen.getByTestId('bridge-deposit-review-confirm')).toBeInTheDocument();
  };

  it('reports a real tracking-row creation failure on the review surface', async () => {
    jest
      .mocked(initiateBridgedReceiveTransaction)
      .mockRejectedValueOnce(new Error('private row 42 https://synthetic.invalid/0xabc'));
    await realSlowReview();
    jest.useFakeTimers();
    fireEvent.click(screen.getByTestId('bridge-deposit-review-confirm'));
    await flushBridgePromises();
    expect(screen.getByText('private row 42 https://synthetic.invalid/0xabc')).toBeInTheDocument();
    await expectErrorAfterDwell('raw_bridge_deposit_submit_failed', 'review', {
      kind: 'bridge_deposit_submit',
      bridgeDepositSubmitProducer: 'handle_confirm_catch',
      bridgeSourceRoute: 'unrecorded',
      uiFailureKind: 'validation'
    });
  });

  const typeEthAmount = async () => {
    renderScreen();
    await settle();
    fireEvent.click(screen.getByTestId('send-token-selector'));
    await settle();
    fireEvent.click(screen.getByTestId('pick-eth'));
    await settle();
    jest.useFakeTimers();
    fireEvent.change(screen.getByTestId('send-amount-input'), { target: { value: '1.5' } });
    await flushBridgePromises();
  };
  // Review is reached under no ceiling; one that lands while it is open holds Confirm there.
  const ceilingOnReview = async () => {
    await realSlowReview();
    jest.useFakeTimers();
    mockBridgeInCapUsd = 1;
    act(() => publishSnapshot({ ...mockSnapshot }));
    await flushBridgePromises();
  };
  const ethQuote = { ETH: { price: 2000, change24h: 0, percentageChange24h: 0, kind: 'market' as const } };

  it('reports a ceiling the typed deposit passes by its own copy on the amount field', async () => {
    mockTokenPrices = ethQuote;
    mockBridgeInCapUsd = 1;
    await typeEthAmount();
    expect(screen.getByText(/^bridgeDepositBalanceCapExceeded /)).toBeInTheDocument();
    await expectErrorAfterDwell('bridgeDepositBalanceCapExceeded', 'field');
  });

  it('reports a ceiling the deposit passes by its own copy on the review', async () => {
    mockTokenPrices = ethQuote;
    await ceilingOnReview();
    expect(screen.getByText(/^bridgeDepositBalanceCapExceeded /)).toBeInTheDocument();
    await expectErrorAfterDwell('bridgeDepositBalanceCapExceeded', 'review');
  });

  it('reports an unpriced deposit token under a ceiling by its own copy on the amount field', async () => {
    mockBridgeInCapUsd = 1;
    await typeEthAmount();
    expect(screen.getByText(/^bridgeDepositBalanceCapUnpriced /)).toBeInTheDocument();
    await expectErrorAfterDwell('bridgeDepositBalanceCapUnpriced', 'field');
  });

  it('reports an unpriced deposit token under a ceiling by its own copy on the review', async () => {
    await ceilingOnReview();
    expect(screen.getByText(/^bridgeDepositBalanceCapUnpriced /)).toBeInTheDocument();
    await expectErrorAfterDwell('bridgeDepositBalanceCapUnpriced', 'review');
  });

  it('holds an ETH deposit with no quote yet under a ceiling without calling it unpriced', async () => {
    mockPendingUsdMarkets.add('ETH');
    mockBridgeInCapUsd = 1;
    await typeEthAmount();
    expect(screen.getByTestId('send-amount-confirm')).toBeDisabled();
    expect(screen.queryByText(/^bridgeDepositBalanceCap/)).not.toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  });

  // An ERC-20 is weighed at its own quote, under the price symbol of the faucet that delivers it, not at par.
  const WBTC_FAUCET = '0x00000000000000000000000000f1f1';
  const WBTC_LISTING: AgglayerDepositToken = {
    symbol: 'WBTC',
    contractAddress: '0x00000000000000000000000000000000000000d1',
    decimals: 8,
    midenFaucetId: WBTC_FAUCET,
    scale: 2
  };
  const NEXT_EVM_ADDRESS = '0x00000000000000000000000000000000000000e1';
  const ARC_CHAIN_ID = 5042002;
  const ARC_USDC = '0x3600000000000000000000000000000000000000';
  const NEXT_ARC_USDC = '0x00000000000000000000000000000000000000c9';
  const useChainSpecificRpc = () => {
    mockGetChain = chainId => ({ rpcUrl: `https://rpc.test/${chainId}`, name: 'Sepolia' });
  };
  const useCircleTestSnapshot = () => {
    const config = READY_SNAPSHOT.config;
    if (!config) throw new Error('Synthetic ready bridge config is missing');
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    mockSnapshot = {
      ...READY_SNAPSHOT,
      config: {
        ...config,
        supportedEvmChains: { ...TEST_BRIDGE_CONFIG.supportedEvmChains, ...config.supportedEvmChains }
      }
    };
  };
  const publishCircleContract = (address: `0x${string}`) => {
    const runtimeConfig = mockBridgeSnapshot?.config ?? TEST_BRIDGE_CONFIG;
    const entry = Object.entries(runtimeConfig.supportedEvmChains).find(([, chain]) => chain.chainId === ARC_CHAIN_ID);
    if (!entry) throw new Error('Synthetic Arc chain is missing');
    const [key, arc] = entry;
    const route = arc.bridges.usdcx;
    const usdc = route?.tokens.USDC;
    if (!route || !usdc) throw new Error('Synthetic Arc USDC source is missing');
    const updatedArc = {
      ...arc,
      bridges: {
        ...arc.bridges,
        usdcx: {
          ...route,
          tokens: { ...route.tokens, USDC: { ...usdc, contractAddress: address } }
        }
      }
    };
    const runtime = {
      ...runtimeConfig,
      supportedEvmChains: { ...runtimeConfig.supportedEvmChains, [key]: updatedArc }
    };
    mockBridgeSnapshot = { ...(mockBridgeSnapshot ?? TEST_BRIDGE_CONFIG_SNAPSHOT), config: runtime };
    const screenConfig = mockSnapshot.config ?? runtime;
    mockSnapshot = {
      ...mockSnapshot,
      config: {
        ...screenConfig,
        supportedEvmChains: { ...screenConfig.supportedEvmChains, [key]: updatedArc }
      }
    } as MockSnapshot;
    publishSnapshot(mockSnapshot);
    publishMockBridgeSnapshot();
  };
  const chooseDepositToken = async (token: DepositToken) => {
    act(() => mockLastTokenSelect(token));
    await flushBridgePromises();
  };
  const typeFundedAmount = async () => {
    fireEvent.change(screen.getByTestId('send-amount-input'), { target: { value: '1.5' } });
    await flushBridgePromises();
    expect(mockFormGuardFrames.at(-1)?.isValidAmount).toBe(true);
  };
  const renderSelectedAmount = async (token: DepositToken) => {
    Object.assign(epochState, { quoteEVMToMiden: jest.fn().mockResolvedValue(undefined) });
    const view = renderScreen();
    await settle();
    if (token !== 'USDC') await chooseDepositToken(token);
    await typeFundedAmount();
    return view;
  };
  const expectContinueGuard = async (
    view: ReturnType<typeof renderScreen>,
    changeIdentity: () => void,
    routeControl: string,
    expectedRead?: ExpectedBalanceRead
  ) => {
    const firstAfterSwitch = mockFormGuardFrames.length;
    const pending = holdBalanceReads();
    changeIdentity();
    await settle();
    const first = mockFormGuardFrames[firstAfterSwitch];
    if (!first) throw new Error('The identity switch did not render the amount form');
    if (expectedRead) requireHeldBalanceRead(pending, expectedRead);
    act(() => first.onContinue());
    await flushBridgePromises();
    await settle();
    expect(screen.queryByTestId(routeControl)).not.toBeInTheDocument();
    expect(first.tokenBalance).toBeNull();
    expect(first.isValidAmount).toBe(false);
    return { view, pending };
  };
  const reachRealEthReview = async () => {
    const view = renderScreen();
    await settle();
    fireEvent.click(screen.getByTestId('send-token-selector'));
    await settle();
    fireEvent.click(screen.getByTestId('pick-eth'));
    await settle();
    await typeFundedAmount();
    fireEvent.click(screen.getByTestId('send-amount-confirm'));
    await screen.findByTestId('pick-slow');
    fireEvent.click(screen.getByTestId('pick-slow'));
    await settle();
    fireEvent.click(screen.getByTestId('confirm-route'));
    await screen.findByTestId('bridge-deposit-review-confirm');
    expect(screen.getByTestId('bridge-deposit-review-confirm')).toBeInTheDocument();
    return view;
  };
  const expectReviewGuard = async (changeIdentity: () => void, expectedRead?: ExpectedBalanceRead) => {
    const firstAfterSwitch = mockReviewGuardFrames.length;
    const pending = holdBalanceReads();
    changeIdentity();
    await flushBridgePromises();
    const first = mockReviewGuardFrames[firstAfterSwitch];
    if (!first) throw new Error('The identity switch did not render the review');
    if (expectedRead) requireHeldBalanceRead(pending, expectedRead);
    await act(async () => {
      void first.onConfirm();
      await Promise.resolve();
    });
    await flushBridgePromises();
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    expect(first.canConfirm).toBe(false);
    return pending;
  };
  const typeErc20Amount = async () => {
    renderScreen();
    await settle();
    act(() => mockLastTokenSelect({ kind: 'erc20', contractAddress: WBTC_LISTING.contractAddress }));
    await settle();
    jest.useFakeTimers();
    fireEvent.change(screen.getByTestId('send-amount-input'), { target: { value: '1.5' } });
    await flushBridgePromises();
  };

  it('identity guard holds Continue when the account changes for Circle USDC', async () => {
    useChainSpecificRpc();
    useCircleTestSnapshot();
    const view = await renderSelectedAmount('CIRCLE_USDC');

    await expectContinueGuard(
      view,
      () => view.rerender(depositScreen(undefined, NEXT_EVM_ADDRESS)),
      'usdcx-confirm-route',
      {
        url: `https://rpc.test/${ARC_CHAIN_ID}`,
        method: 'eth_call',
        account: NEXT_EVM_ADDRESS,
        contract: ARC_USDC,
        selector: '0x70a08231'
      }
    );
    expect(mockFormGuardFrames.at(-1)?.tokenBalance).toBeNull();
  });

  it('identity guard holds Continue when the account changes for epoch USDC', async () => {
    useChainSpecificRpc();
    const view = await renderSelectedAmount('USDC');
    const usdc = READY_SNAPSHOT.config?.supportedEvmChains.source.bridges.epoch.tokens.USDC.contractAddress;
    if (!usdc) throw new Error('Synthetic Epoch USDC address is missing');

    await expectContinueGuard(view, () => view.rerender(depositScreen(undefined, NEXT_EVM_ADDRESS)), 'confirm-route', {
      url: 'https://rpc.test/11155111',
      method: 'eth_call',
      account: NEXT_EVM_ADDRESS,
      contract: usdc,
      selector: '0xf8b2cb4f'
    });
    expect(mockFormGuardFrames.at(-1)?.tokenBalance).toBeNull();
  });

  it('identity guard holds Continue when the account changes for an ERC-20', async () => {
    useChainSpecificRpc();
    mockDepositTokens = [WBTC_LISTING];
    const view = await renderSelectedAmount({ kind: 'erc20', contractAddress: WBTC_LISTING.contractAddress });

    await expectContinueGuard(view, () => view.rerender(depositScreen(undefined, NEXT_EVM_ADDRESS)), 'confirm-route', {
      url: 'https://rpc.test/11155111',
      method: 'eth_call',
      account: NEXT_EVM_ADDRESS,
      contract: WBTC_LISTING.contractAddress,
      selector: '0x70a08231'
    });
    expect(mockFormGuardFrames.at(-1)?.tokenBalance).toBeNull();
  });

  it('identity guard holds Confirm when the account changes for ETH', async () => {
    useChainSpecificRpc();
    const view = await reachRealEthReview();

    await expectReviewGuard(() => view.rerender(depositScreen(undefined, NEXT_EVM_ADDRESS)), {
      url: 'https://rpc.test/11155111',
      method: 'eth_getBalance',
      account: NEXT_EVM_ADDRESS
    });
    expect(mockReviewGuardFrames.at(-1)?.canConfirm).toBe(false);
  });

  it('identity guard holds Continue when the epoch chain changes for USDC', async () => {
    useChainSpecificRpc();
    const view = await renderSelectedAmount('USDC');
    const config = mockSnapshot.config;
    if (!config) throw new Error('Synthetic ready bridge config is missing');

    await expectContinueGuard(
      view,
      () => act(() => publishSnapshot({ ...mockSnapshot, config: updateMockConfig(config, { chainId: 84532 }) })),
      'confirm-route',
      {
        url: 'https://rpc.test/84532',
        method: 'eth_call',
        account: EVM_ADDRESS,
        contract: config.supportedEvmChains.source.bridges.epoch.tokens.USDC.contractAddress,
        selector: '0xf8b2cb4f'
      }
    );
    expect(mockFormGuardFrames.at(-1)?.tokenBalance).toBeNull();
  });

  it('identity guard holds Confirm when the AggLayer chain changes for ETH', async () => {
    useChainSpecificRpc();
    await reachRealEthReview();

    await expectReviewGuard(
      () => {
        mockAgglayerChainId = 84532;
        act(() => publishSnapshot({ ...mockSnapshot }));
      },
      {
        url: 'https://rpc.test/84532',
        method: 'eth_getBalance',
        account: EVM_ADDRESS
      }
    );
    expect(mockReviewGuardFrames.at(-1)?.canConfirm).toBe(false);
  });

  it('identity guard holds Continue when the AggLayer chain changes for an ERC-20', async () => {
    useChainSpecificRpc();
    mockDepositTokens = [WBTC_LISTING];
    const view = await renderSelectedAmount({ kind: 'erc20', contractAddress: WBTC_LISTING.contractAddress });

    await expectContinueGuard(
      view,
      () => {
        mockAgglayerChainId = 84532;
        act(() => publishSnapshot({ ...mockSnapshot }));
      },
      'confirm-route',
      {
        url: 'https://rpc.test/84532',
        method: 'eth_call',
        account: EVM_ADDRESS,
        contract: WBTC_LISTING.contractAddress,
        selector: '0x70a08231'
      }
    );
    expect(mockFormGuardFrames.at(-1)?.tokenBalance).toBeNull();
  });

  it('identity guard holds Continue when the Arc USDC contract changes', async () => {
    useChainSpecificRpc();
    useCircleTestSnapshot();
    const view = await renderSelectedAmount('CIRCLE_USDC');

    await expectContinueGuard(view, () => act(() => publishCircleContract(NEXT_ARC_USDC)), 'usdcx-confirm-route', {
      url: `https://rpc.test/${ARC_CHAIN_ID}`,
      method: 'eth_call',
      account: EVM_ADDRESS,
      contract: NEXT_ARC_USDC,
      selector: '0x70a08231'
    });
    expect(mockFormGuardFrames.at(-1)?.tokenBalance).toBeNull();
  });

  it('drops the Circle balance before falling back to ETH when Circle availability turns off', async () => {
    useChainSpecificRpc();
    useCircleTestSnapshot();
    const view = await renderSelectedAmount('CIRCLE_USDC');

    await expectContinueGuard(
      view,
      () => {
        mockAvailability = {
          ...mockAvailability,
          usdcxDeposit: { state: 'unavailable', reason: 'not-configured', detail: 'not available' }
        };
        act(() => publishSnapshot({ ...mockSnapshot }));
      },
      'usdcx-confirm-route'
    );
    expect(screen.getByTestId('send-token-selector')).toHaveTextContent('ETH');
  });

  it('shows an unreadable balance and holds Continue after an Epoch balance read fails', async () => {
    useChainSpecificRpc();
    answerBalance(FUNDED);
    await renderSelectedAmount('USDC');

    const config = mockSnapshot.config;
    if (!config) throw new Error('Synthetic ready bridge config is missing');
    answerBalance(null);
    act(() => publishSnapshot({ ...mockSnapshot, config: updateMockConfig(config, { chainId: 84532 }) }));
    await settle();

    const latest = mockFormGuardFrames.at(-1);
    if (!latest) throw new Error('The failed Epoch balance did not render the amount form');
    expect(latest.tokenBalance).toBeNull();
    expect(latest.balanceUnreadable).toBe(true);
    expect(latest.isValidAmount).toBe(false);
    act(() => latest.onContinue());
    await flushBridgePromises();
    expect(screen.queryByTestId('confirm-route')).not.toBeInTheDocument();
  });

  it('shows an unreadable balance and holds Continue after an ETH balance read fails', async () => {
    useChainSpecificRpc();
    answerBalance(FUNDED);
    await renderSelectedAmount('ETH');

    answerBalance(null);
    mockAgglayerChainId = 84532;
    act(() => publishSnapshot({ ...mockSnapshot }));
    await settle();

    const latest = mockFormGuardFrames.at(-1);
    if (!latest) throw new Error('The failed ETH balance did not render the amount form');
    expect(latest.tokenBalance).toBeNull();
    expect(latest.balanceUnreadable).toBe(true);
    expect(latest.isValidAmount).toBe(false);
    act(() => latest.onContinue());
    await flushBridgePromises();
    expect(screen.queryByTestId('confirm-route')).not.toBeInTheDocument();
  });

  interface LateBalanceScenario {
    name: string;
    token: DepositToken;
    setup?: () => void;
    change: (view: ReturnType<typeof renderScreen>) => void;
    oldRead: ExpectedBalanceRead;
    currentRead: ExpectedBalanceRead;
    routeControl: string;
  }
  const epochUsdc = READY_SNAPSHOT.config?.supportedEvmChains.source.bridges.epoch.tokens.USDC.contractAddress;
  if (!epochUsdc) throw new Error('Synthetic Epoch USDC address is missing');
  const sameAccount = EVM_ADDRESS;
  const lateBalanceScenarios: LateBalanceScenario[] = [
    {
      name: 'late prior balance discards Circle balanceOf after an account change',
      token: 'CIRCLE_USDC',
      setup: useCircleTestSnapshot,
      change: view => view.rerender(depositScreen(undefined, NEXT_EVM_ADDRESS)),
      oldRead: {
        url: `https://rpc.test/${ARC_CHAIN_ID}`,
        method: 'eth_call',
        account: sameAccount,
        contract: ARC_USDC,
        selector: '0x70a08231'
      },
      currentRead: {
        url: `https://rpc.test/${ARC_CHAIN_ID}`,
        method: 'eth_call',
        account: NEXT_EVM_ADDRESS,
        contract: ARC_USDC,
        selector: '0x70a08231'
      },
      routeControl: 'usdcx-confirm-route'
    },
    {
      name: 'late prior balance discards epoch getBalance after an account change',
      token: 'USDC',
      change: view => view.rerender(depositScreen(undefined, NEXT_EVM_ADDRESS)),
      oldRead: {
        url: 'https://rpc.test/11155111',
        method: 'eth_call',
        account: sameAccount,
        contract: epochUsdc,
        selector: '0xf8b2cb4f'
      },
      currentRead: {
        url: 'https://rpc.test/11155111',
        method: 'eth_call',
        account: NEXT_EVM_ADDRESS,
        contract: epochUsdc,
        selector: '0xf8b2cb4f'
      },
      routeControl: 'confirm-route'
    },
    {
      name: 'late prior balance discards ERC-20 balanceOf after an account change',
      token: { kind: 'erc20', contractAddress: WBTC_LISTING.contractAddress },
      setup: () => {
        mockDepositTokens = [WBTC_LISTING];
      },
      change: view => view.rerender(depositScreen(undefined, NEXT_EVM_ADDRESS)),
      oldRead: {
        url: 'https://rpc.test/11155111',
        method: 'eth_call',
        account: sameAccount,
        contract: WBTC_LISTING.contractAddress,
        selector: '0x70a08231'
      },
      currentRead: {
        url: 'https://rpc.test/11155111',
        method: 'eth_call',
        account: NEXT_EVM_ADDRESS,
        contract: WBTC_LISTING.contractAddress,
        selector: '0x70a08231'
      },
      routeControl: 'confirm-route'
    },
    {
      name: 'late prior balance discards eth_getBalance after an account change',
      token: 'ETH',
      change: view => view.rerender(depositScreen(undefined, NEXT_EVM_ADDRESS)),
      oldRead: {
        url: 'https://rpc.test/11155111',
        method: 'eth_getBalance',
        account: sameAccount
      },
      currentRead: {
        url: 'https://rpc.test/11155111',
        method: 'eth_getBalance',
        account: NEXT_EVM_ADDRESS
      },
      routeControl: 'confirm-route'
    },
    {
      name: 'late prior balance discards eth_getBalance after a chain change',
      token: 'ETH',
      change: () => {
        mockAgglayerChainId = 84532;
        act(() => publishSnapshot({ ...mockSnapshot }));
      },
      oldRead: {
        url: 'https://rpc.test/11155111',
        method: 'eth_getBalance',
        account: sameAccount
      },
      currentRead: {
        url: 'https://rpc.test/84532',
        method: 'eth_getBalance',
        account: sameAccount
      },
      routeControl: 'confirm-route'
    },
    {
      name: 'late prior balance discards ERC-20 balanceOf after a chain change',
      token: { kind: 'erc20', contractAddress: WBTC_LISTING.contractAddress },
      setup: () => {
        mockDepositTokens = [WBTC_LISTING];
      },
      change: () => {
        mockAgglayerChainId = 84532;
        act(() => publishSnapshot({ ...mockSnapshot }));
      },
      oldRead: {
        url: 'https://rpc.test/11155111',
        method: 'eth_call',
        account: sameAccount,
        contract: WBTC_LISTING.contractAddress,
        selector: '0x70a08231'
      },
      currentRead: {
        url: 'https://rpc.test/84532',
        method: 'eth_call',
        account: sameAccount,
        contract: WBTC_LISTING.contractAddress,
        selector: '0x70a08231'
      },
      routeControl: 'confirm-route'
    },
    {
      name: 'late prior balance discards epoch getBalance after a chain change',
      token: 'USDC',
      change: () => {
        const config = mockSnapshot.config;
        if (!config) throw new Error('Synthetic ready bridge config is missing');
        act(() => publishSnapshot({ ...mockSnapshot, config: updateMockConfig(config, { chainId: 84532 }) }));
      },
      oldRead: {
        url: 'https://rpc.test/11155111',
        method: 'eth_call',
        account: sameAccount,
        contract: epochUsdc,
        selector: '0xf8b2cb4f'
      },
      currentRead: {
        url: 'https://rpc.test/84532',
        method: 'eth_call',
        account: sameAccount,
        contract: epochUsdc,
        selector: '0xf8b2cb4f'
      },
      routeControl: 'confirm-route'
    },
    {
      name: 'late prior balance discards Circle balanceOf after a contract change',
      token: 'CIRCLE_USDC',
      setup: useCircleTestSnapshot,
      change: () => {
        act(() => publishCircleContract(NEXT_ARC_USDC));
      },
      oldRead: {
        url: `https://rpc.test/${ARC_CHAIN_ID}`,
        method: 'eth_call',
        account: sameAccount,
        contract: ARC_USDC,
        selector: '0x70a08231'
      },
      currentRead: {
        url: `https://rpc.test/${ARC_CHAIN_ID}`,
        method: 'eth_call',
        account: sameAccount,
        contract: NEXT_ARC_USDC,
        selector: '0x70a08231'
      },
      routeControl: 'usdcx-confirm-route'
    }
  ];
  it.each(lateBalanceScenarios)('$name', async scenario => {
    useChainSpecificRpc();
    scenario.setup?.();
    answerBalance(FUNDED);
    const pending = holdBalanceReads();
    const view = renderScreen();
    await flushBridgePromises();
    if (scenario.token !== 'USDC') await chooseDepositToken(scenario.token);

    Object.assign(epochState, { quoteEVMToMiden: jest.fn().mockResolvedValue(undefined) });
    fireEvent.change(screen.getByTestId('send-amount-input'), { target: { value: '1.5' } });
    await settle();
    scenario.change(view);
    await settle();
    const prior = requireHeldBalanceRead(pending, scenario.oldRead);
    expect(requireHeldBalanceRead(pending, scenario.currentRead)).not.toBe(prior);
    const afterResolution = mockFormGuardFrames.length;
    prior.resolve(FUNDED);
    await settle();
    const frames = mockFormGuardFrames.slice(afterResolution);
    expect(frames).toHaveLength(0);
    const latest = mockFormGuardFrames.at(-1);
    if (!latest) throw new Error('The late balance did not render the amount form');
    expect(latest.isValidAmount).toBe(false);
    act(() => latest.onContinue());
    await flushBridgePromises();
    expect(screen.queryByTestId(scenario.routeControl)).not.toBeInTheDocument();
  });

  const erc20IdentityChanges: Array<{
    name: string;
    change: (view: ReturnType<typeof renderScreen>) => void;
    currentRead: ExpectedBalanceRead;
  }> = [
    {
      name: 'account',
      change: (view: ReturnType<typeof renderScreen>) => view.rerender(depositScreen(undefined, NEXT_EVM_ADDRESS)),
      currentRead: {
        url: 'https://rpc.test/11155111',
        method: 'eth_call',
        account: NEXT_EVM_ADDRESS,
        contract: WBTC_LISTING.contractAddress,
        selector: '0x70a08231'
      }
    },
    {
      name: 'AggLayer chain',
      change: () => {
        mockAgglayerChainId = 84532;
        act(() => publishSnapshot({ ...mockSnapshot }));
      },
      currentRead: {
        url: 'https://rpc.test/84532',
        method: 'eth_call',
        account: EVM_ADDRESS,
        contract: WBTC_LISTING.contractAddress,
        selector: '0x70a08231'
      }
    },
    {
      name: 'offered-token set',
      change: () => {
        mockDepositTokens = [
          WBTC_LISTING,
          { ...WBTC_LISTING, symbol: 'WBTC2', contractAddress: '0x00000000000000000000000000000000000000d2' }
        ];
        act(() => publishSnapshot({ ...mockSnapshot }));
      },
      currentRead: {
        url: 'https://rpc.test/11155111',
        method: 'eth_call',
        account: EVM_ADDRESS,
        contract: WBTC_LISTING.contractAddress,
        selector: '0x70a08231'
      }
    }
  ];

  it.each(erc20IdentityChanges)('aborts the offered ERC-20 fetch after an $name change', async scenario => {
    useChainSpecificRpc();
    mockDepositTokens = [WBTC_LISTING];
    answerBalance(FUNDED);
    const pending = holdBalanceReads();
    const view = renderScreen();
    await settle();
    await chooseDepositToken({ kind: 'erc20', contractAddress: WBTC_LISTING.contractAddress });
    const prior = requireHeldBalanceRead(pending, {
      url: 'https://rpc.test/11155111',
      method: 'eth_call',
      account: EVM_ADDRESS,
      contract: WBTC_LISTING.contractAddress,
      selector: '0x70a08231'
    });

    scenario.change(view);
    await settle();

    expect(prior.signal?.aborted).toBe(true);
    const current = pending.find(
      candidate => candidate !== prior && matchesBalanceRead(candidate, scenario.currentRead)
    );
    if (!current) throw new Error(`No replacement ERC-20 read matched ${scenario.name}`);
    expect(current.signal?.aborted).toBe(false);

    const afterResolution = mockFormGuardFrames.length;
    prior.resolve(FUNDED);
    await settle();
    expect(mockFormGuardFrames.slice(afterResolution)).toHaveLength(0);
  });

  it('uses the refreshed Circle interval balance to release a held amount', async () => {
    useChainSpecificRpc();
    useCircleTestSnapshot();
    answerBalance(1_000_000n);
    renderScreen();
    await flushBridgePromises();
    await chooseDepositToken('CIRCLE_USDC');
    jest.useFakeTimers();
    fireEvent.change(screen.getByTestId('send-amount-input'), { target: { value: '1.5' } });
    await flushBridgePromises();
    expect(mockFormGuardFrames.at(-1)?.isValidAmount).toBe(false);

    const pending = holdBalanceReads();
    await act(async () => {
      jest.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    const intervalRead = requireHeldBalanceRead(pending, {
      url: `https://rpc.test/${ARC_CHAIN_ID}`,
      method: 'eth_call',
      account: EVM_ADDRESS,
      contract: ARC_USDC,
      selector: '0x70a08231'
    });
    intervalRead.resolve(2_000_000n);
    await flushBridgePromises();

    expect(mockLastCircleBalanceValue).toBe(2_000_000n);
    expect(mockFormGuardFrames.at(-1)?.isValidAmount).toBe(true);
    jest.useRealTimers();
  });

  it('late prior balance discards the Circle interval balanceOf when availability turns off', async () => {
    useChainSpecificRpc();
    useCircleTestSnapshot();
    answerBalance(1_000_000n);
    renderScreen();
    await flushBridgePromises();
    await chooseDepositToken('CIRCLE_USDC');
    jest.useFakeTimers();
    fireEvent.change(screen.getByTestId('send-amount-input'), { target: { value: '1.5' } });
    await flushBridgePromises();
    expect(mockFormGuardFrames.at(-1)?.isValidAmount).toBe(false);

    const pending = holdBalanceReads();
    await act(async () => {
      jest.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    await flushBridgePromises();
    const intervalRead = requireHeldBalanceRead(pending, {
      url: `https://rpc.test/${ARC_CHAIN_ID}`,
      method: 'eth_call',
      account: EVM_ADDRESS,
      contract: ARC_USDC,
      selector: '0x70a08231'
    });
    mockAvailability = {
      ...mockAvailability,
      usdcxDeposit: { state: 'unavailable', reason: 'not-configured', detail: 'not available' }
    };
    act(() => publishSnapshot({ ...mockSnapshot }));
    await flushBridgePromises();
    intervalRead.resolve(FUNDED);
    await flushBridgePromises();

    expect(mockLastCircleBalanceValue).toBeNull();
    expect(mockLastCircleLoading).toBe(false);
    const latest = mockFormGuardFrames.at(-1);
    if (!latest) throw new Error('The interval balance did not render the amount form');
    act(() => latest.onContinue());
    await flushBridgePromises();
    expect(screen.queryByTestId('usdcx-confirm-route')).not.toBeInTheDocument();
    jest.useRealTimers();
  });

  it('withholds the empty token list while wallet holdings are loading', async () => {
    mockTokenApiUrl = 'https://tokens.test';
    let resolveHoldings!: (tokens: Erc20Holding[]) => void;
    mockReadErc20Holdings = () =>
      new Promise<Erc20Holding[]>(resolve => {
        resolveHoldings = tokens => resolve(tokens);
      });
    answerBalance(0n);
    renderScreen();
    await settle();
    fireEvent.click(screen.getByTestId('send-token-selector'));
    await settle();

    expect(screen.getByTestId('pick-eth')).toBeInTheDocument();
    expect(screen.getByTestId('holdings-pending')).toBeInTheDocument();

    await act(async () => {
      resolveHoldings([]);
      await Promise.resolve();
    });
    await settle();
    expect(screen.queryByTestId('holdings-pending')).not.toBeInTheDocument();
  });

  it('shows the unavailable list when wallet holdings are rejected', async () => {
    mockTokenApiUrl = 'https://tokens.test';
    mockReadErc20Holdings = () => Promise.reject(new Error('synthetic wallet holdings failure'));
    answerBalance(0n);
    renderScreen();
    await settle();
    fireEvent.click(screen.getByTestId('send-token-selector'));
    await settle();

    expect(screen.getByTestId('bridge-token-list-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('holdings-pending')).not.toBeInTheDocument();
  });

  it('passes a failed Circle balance to the token drawer as unreadable', async () => {
    useCircleTestSnapshot();
    answerBalance(null);
    renderScreen();
    await settle();
    await settle();

    expect(mockLastCircleBalance).toBe('0');
    expect(mockLastCircleBalanceValue).toBeNull();
    expect(mockLastCircleLoading).toBe(false);
  });

  it('holds an ERC-20 deposit its own quote takes past the ceiling, though it would clear at par', async () => {
    mockPriceSymbols.set(WBTC_FAUCET, 'BTC');
    mockTokenPrices = { BTC: { price: 60000, change24h: 0, percentageChange24h: 0, kind: 'market' as const } };
    mockBridgeInCapUsd = 100;
    mockDepositTokens = [WBTC_LISTING];
    await typeErc20Amount();
    expect(screen.getByText(/^bridgeDepositBalanceCapExceeded /)).toBeInTheDocument();
    await expectErrorAfterDwell('bridgeDepositBalanceCapExceeded', 'field');
  });

  it('holds an ERC-20 deposit whose market the feed has ruled out as unpriced', async () => {
    mockPriceSymbols.set(WBTC_FAUCET, 'BTC');
    mockBridgeInCapUsd = 100;
    mockDepositTokens = [WBTC_LISTING];
    await typeErc20Amount();
    expect(screen.getByText(/^bridgeDepositBalanceCapUnpriced /)).toBeInTheDocument();
    await expectErrorAfterDwell('bridgeDepositBalanceCapUnpriced', 'field');
  });

  // A test network offers a held token the registry has no faucet for yet: there is no price symbol to quote it by.
  it('holds an ERC-20 deposit with no delivery faucet as unpriced, though its own symbol is quoted', async () => {
    mockTokenApiUrl = 'https://tokens.test';
    mockHeldErc20s = [{ contractAddress: WBTC_LISTING.contractAddress, symbol: 'WBTC', decimals: 8, value: FUNDED }];
    mockPendingUsdMarkets.add('WBTC');
    mockTokenPrices = { WBTC: { price: 1, change24h: 0, percentageChange24h: 0, kind: 'market' as const } };
    mockBridgeInCapUsd = 100;
    await typeErc20Amount();
    expect(screen.getByText(/^bridgeDepositBalanceCapUnpriced /)).toBeInTheDocument();
    await expectErrorAfterDwell('bridgeDepositBalanceCapUnpriced', 'field');
  });

  it('holds an ERC-20 deposit whose quote is still on its way without calling it unpriced', async () => {
    mockPriceSymbols.set(WBTC_FAUCET, 'BTC');
    mockPendingUsdMarkets.add('BTC');
    mockBridgeInCapUsd = 100;
    mockDepositTokens = [WBTC_LISTING];
    await typeErc20Amount();
    expect(screen.getByTestId('send-amount-confirm')).toBeDisabled();
    expect(screen.queryByText(/^bridgeDepositBalanceCap/)).not.toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  });

  const typeUsdcAmount = async (cap: number) => {
    mockBridgeInCapUsd = cap;
    Object.assign(epochState, { quoteEVMToMiden: jest.fn().mockResolvedValue(undefined) });
    renderScreen();
    await settle();
    jest.useFakeTimers();
    fireEvent.change(screen.getByTestId('send-amount-input'), { target: { value: '1.5' } });
    await flushBridgePromises();
    expect(screen.getByTestId('send-amount-input')).toHaveValue('1.5');
  };

  it('weighs a USDC deposit at par with no quote: a $2 ceiling clears 1.5 USDC', async () => {
    await typeUsdcAmount(2);
    expect(screen.queryByText(/^bridgeDepositBalanceCap/)).not.toBeInTheDocument();
  });

  it('weighs a USDC deposit at par with no quote: a $1 ceiling holds 1.5 USDC', async () => {
    await typeUsdcAmount(1);
    expect(screen.getByText(/^bridgeDepositBalanceCapExceeded /)).toBeInTheDocument();
  });

  it('reports the actual balance-read failure through the real amount field', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      json: async () => ({ error: { message: 'private balance 42 https://synthetic.invalid/0xabc' } })
    });
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    expect(screen.getByText('private balance 42 https://synthetic.invalid/0xabc')).toBeInTheDocument();
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'fast_usdc',
      bridgeBalanceStage: 'rpc_rejected'
    });
    expect(screen.getByTestId('send-token-selector')).toHaveTextContent('unavailable');
  });

  it('shows a known zero USDC balance as available', async () => {
    answerBalance(0n);
    renderScreen();
    await flushBridgePromises();

    const selector = screen.getByTestId('send-token-selector');
    expect(selector).toHaveTextContent('available 0');
    expect(selector).not.toHaveTextContent('unavailable');
  });

  it('keeps a pending USDC balance off the available line', async () => {
    global.fetch = jest.fn(() => new Promise(() => undefined));
    renderScreen();
    await flushBridgePromises();

    const selector = screen.getByTestId('send-token-selector');
    expect(selector).toHaveTextContent('Test Epoch USDC');
    expect(selector).not.toHaveTextContent('unavailable');
    expect(selector).not.toHaveTextContent(/\bavailable\b/);
  });

  const failedBalanceReads: [string, () => void][] = [
    [
      'request',
      () => {
        global.fetch = jest.fn().mockRejectedValue(new Error('synthetic transport failure'));
      }
    ],
    [
      'response_decode',
      () => {
        global.fetch = jest.fn().mockResolvedValue({
          json: async () => {
            throw new SyntaxError('synthetic JSON failure');
          }
        });
      }
    ],
    [
      'value_decode',
      () => {
        global.fetch = jest.fn().mockResolvedValue({ json: async () => ({ result: 'not hex data' }) });
      }
    ]
  ];

  it.each(failedBalanceReads)('reports the final Fast USDC %s failure at the real field', async (stage, setup) => {
    setup();
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    expect(screen.getByTestId('send-amount-confirm')).toBeDisabled();
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'fast_usdc',
      bridgeBalanceStage: stage
    });
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
  });

  it('records local balance input validation without claiming an RPC failure', async () => {
    jest.useFakeTimers();
    render(depositScreen(undefined, 'synthetic-invalid-address'));
    await flushBridgePromises();
    expect(screen.getByText(/^Invalid EVM address:/)).toBeInTheDocument();
    const methods = jest.mocked(global.fetch).mock.calls.map(([, init]) => {
      const payload: { method?: string } = JSON.parse(String(init?.body ?? '{}'));
      return payload.method;
    });
    expect(methods).not.toContain('eth_call');
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'fast_usdc',
      bridgeBalanceStage: 'input_validation'
    });
  });

  it('records a balance encoding exception before the request is issued', async () => {
    mockBalanceEncodingFailure = true;
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    expect(screen.getByText('synthetic balance encoding failure')).toBeInTheDocument();
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'fast_usdc',
      bridgeBalanceStage: 'request_build'
    });
  });

  it('records ABI decoding after a hex response without calling it a transport failure', async () => {
    global.fetch = jest.fn().mockResolvedValue({ json: async () => ({ result: '0x' }) });
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    expect(screen.getByTestId('send-amount-confirm')).toBeDisabled();
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'fast_usdc',
      bridgeBalanceStage: 'value_decode'
    });
  });

  it('records native numeric decoding on the selected native balance', async () => {
    global.fetch = jest.fn().mockResolvedValue({ json: async () => ({ result: 'not a number' }) });
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    act(() => mockLastTokenSelect('ETH'));
    await flushBridgePromises();
    expect(screen.getByTestId('send-amount-confirm')).toBeDisabled();
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'native',
      bridgeBalanceStage: 'value_decode'
    });
    expect(screen.getByTestId('send-token-selector')).toHaveTextContent('unavailable');
  });

  const answerFastFallback = (finalResult: unknown) => {
    let reads = 0;
    const config = READY_SNAPSHOT.config;
    if (!config) throw new Error('Synthetic ready bridge config is missing');
    const contract = config.supportedEvmChains.source.bridges.epoch.tokens.USDC.contractAddress;
    global.fetch = jest.fn().mockImplementation((_url: unknown, init?: RequestInit) => {
      const payload: { method?: unknown; params?: unknown[] } = JSON.parse(String(init?.body ?? '{}'));
      const call = payload.params?.[0];
      if (
        payload.method === 'eth_call' &&
        typeof call === 'object' &&
        call !== null &&
        'to' in call &&
        call.to === contract &&
        'data' in call &&
        typeof call.data === 'string'
      ) {
        reads++;
        const reply = call.data.startsWith('0x70a08231')
          ? { result: finalResult }
          : { error: { message: 'synthetic first read rejected' } };
        return Promise.resolve({ json: async () => reply });
      }
      return Promise.resolve({ json: async () => ({ result: word(FUNDED) }) });
    });
    return () => reads;
  };

  it('reports the final fallback decoding failure rather than the first rejected RPC', async () => {
    const reads = answerFastFallback('not hex data');
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    expect(reads()).toBe(2);
    expect(screen.getByText('USDC balanceOf returned no data')).toBeInTheDocument();
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'fast_usdc',
      bridgeBalanceStage: 'value_decode'
    });
  });

  it('reports the final fallback timeout at its request stage without changing the read bound', async () => {
    global.fetch = jest.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener('abort', () => reject(signal.reason));
        })
    ) as never;
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(screen.getByText('Request timed out after 15000 ms')).toBeInTheDocument();
    expect(screen.getByTestId('send-amount-confirm')).toBeDisabled();
    const balanceReads = jest.mocked(global.fetch).mock.calls.filter(([, init]) => {
      const payload: { method?: string } = JSON.parse(String(init?.body ?? '{}'));
      return payload.method === 'eth_call';
    });
    expect(balanceReads).toHaveLength(2);
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'fast_usdc',
      bridgeBalanceStage: 'request'
    });
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
  });

  it('keeps a successful balanceOf fallback quiet after getBalance fails', async () => {
    const reads = answerFastFallback(word(FUNDED));
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    expect(reads()).toBe(2);
    expect(screen.getByTestId('send-token-selector')).toHaveTextContent('available');
    expect(screen.queryByText('synthetic first read rejected')).not.toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
  });

  it('records a missing native balance configuration without inventing a request', async () => {
    mockAgglayerChainId = null;
    mockEpochDepositsListed = false;
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    act(() => mockLastTokenSelect('ETH'));
    await flushBridgePromises();
    expect(screen.getByText('The bridge config names no AggLayer chain.')).toBeInTheDocument();
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'native',
      bridgeBalanceStage: 'configuration'
    });
  });

  it('records the selected Circle balance request failure at the real field', async () => {
    const config = READY_SNAPSHOT.config;
    if (!config) throw new Error('Synthetic ready bridge config is missing');
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    mockSnapshot = {
      ...READY_SNAPSHOT,
      config: {
        ...config,
        supportedEvmChains: { ...TEST_BRIDGE_CONFIG.supportedEvmChains, ...config.supportedEvmChains }
      }
    };
    global.fetch = jest.fn().mockRejectedValue(new Error('synthetic Circle balance transport failure'));
    jest.useFakeTimers();
    try {
      renderScreen();
      await flushBridgePromises();
      act(() => mockLastTokenSelect('CIRCLE_USDC'));
      await flushBridgePromises();
      expect(screen.getByText('synthetic Circle balance transport failure')).toBeInTheDocument();
      await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
        kind: 'bridge_balance_read',
        bridgeBalanceBranch: 'circle_usdc',
        bridgeBalanceStage: 'request'
      });
      expect(screen.getByTestId('send-token-selector')).toHaveTextContent('unavailable');
      expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    } finally {
      mockBridgeSnapshot = undefined;
    }
  });

  it('records a removed Circle source as configuration rather than a completed read', async () => {
    mockAgglayerChainId = null;
    mockEpochDepositsListed = false;
    mockSnapshot = { ...READY_SNAPSHOT, status: 'loading' };
    mockAvailability = { usdcxDeposit: { state: 'loading' } };
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    act(() => mockLastTokenSelect('CIRCLE_USDC'));
    await flushBridgePromises();
    mockAvailability = { usdcxDeposit: { state: 'unavailable', reason: 'not-configured', detail: 'no USDCx' } };
    act(() => publishSnapshot({ ...READY_SNAPSHOT }));
    await flushBridgePromises();
    expect(screen.getByText('The bridge config names no USDCx source.')).toBeInTheDocument();
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'circle_usdc',
      bridgeBalanceStage: 'configuration'
    });
  });

  it('keeps a registered-token read failure attached to the selected row', async () => {
    mockDepositTokens = [WBTC_LISTING];
    const answer = global.fetch;
    global.fetch = jest.fn(async (...args: Parameters<typeof fetch>) => {
      const payload: { params?: { to?: string }[] } = JSON.parse(String(args[1]?.body ?? '{}'));
      if (payload.params?.[0]?.to === WBTC_LISTING.contractAddress) {
        throw new Error('synthetic registered token read failure');
      }
      return answer(...args);
    });
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    act(() => mockLastTokenSelect({ kind: 'erc20', contractAddress: WBTC_LISTING.contractAddress }));
    await flushBridgePromises();
    expect(screen.getByText('synthetic registered token read failure')).toBeInTheDocument();
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'registered_erc20',
      bridgeBalanceStage: 'request'
    });
    expect(screen.getByTestId('send-token-selector')).toHaveTextContent('unavailable');
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
  });

  it('does not borrow a sibling registered-token decoding stage for a rejected request', async () => {
    const sibling: AgglayerDepositToken = {
      ...WBTC_LISTING,
      symbol: 'OTHER',
      contractAddress: '0x00000000000000000000000000000000000000d2',
      midenFaucetId: '0x00000000000000000000000000f1f2'
    };
    mockDepositTokens = [WBTC_LISTING, sibling];
    const answer = global.fetch;
    global.fetch = jest.fn().mockImplementation((...args: Parameters<typeof fetch>) => {
      const payload: { params?: { to?: string }[] } = JSON.parse(String(args[1]?.body ?? '{}'));
      if (payload.params?.[0]?.to === WBTC_LISTING.contractAddress) {
        return Promise.reject(new Error('synthetic selected request rejected'));
      }
      if (payload.params?.[0]?.to === sibling.contractAddress) {
        return Promise.resolve({
          json: async () => {
            throw new SyntaxError('synthetic sibling JSON failure');
          }
        });
      }
      return answer(...args);
    });
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    act(() => mockLastTokenSelect({ kind: 'erc20', contractAddress: WBTC_LISTING.contractAddress }));
    await flushBridgePromises();
    expect(screen.getByText('synthetic selected request rejected')).toBeInTheDocument();
    expect(screen.queryByText('synthetic sibling JSON failure')).not.toBeInTheDocument();
    await expectErrorAfterDwell('raw_bridge_balance_failed', 'field', {
      kind: 'bridge_balance_read',
      bridgeBalanceBranch: 'registered_erc20',
      bridgeBalanceStage: 'request'
    });
  });

  it('does not attach a hidden balance failure to an action error', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('synthetic hidden balance failure'));
    Object.assign(epochState, {
      status: 'failed',
      flow: 'evm-to-miden',
      error: 'synthetic displayed action failure'
    });
    jest.useFakeTimers();
    renderScreen();
    await flushBridgePromises();
    expect(screen.getByText('synthetic displayed action failure')).toBeInTheDocument();
    expect(screen.queryByText('synthetic hidden balance failure')).not.toBeInTheDocument();
    await expectErrorAfterDwell('raw_bridge_deposit_failed', 'field');
    expect(screen.getByTestId('send-token-selector')).toHaveTextContent('unavailable');
  });

  it('clears an amount failure when another connected account starts a pending read', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue({ json: async () => ({ error: { message: 'old account balance failed' } }) });
    jest.useFakeTimers();
    const view = renderScreen();
    await flushBridgePromises();
    expect(screen.getByText('old account balance failed')).toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(999);
    });
    global.fetch = jest.fn(() => new Promise<Response>(() => undefined));
    view.rerender(depositScreen(undefined, '0x00000000000000000000000000000000000000e1'));
    await flushBridgePromises();
    expect(screen.queryByText('old account balance failed')).not.toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  });

  it('keeps a successful row creation and the pending deposit quiet', async () => {
    observeBridgeWrites();
    mockMutateAsync.mockImplementation(() => new Promise(() => undefined));
    await realSlowReview();
    jest.useFakeTimers();
    fireEvent.click(screen.getByTestId('bridge-deposit-review-confirm'));
    await flushBridgePromises();
    await act(async () => {
      jest.advanceTimersByTime(0);
    });
    await flushBridgePromises();
    expect(screen.getByText('bridgeDepositProcessing')).toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  });
});

describe('EvmBridgeDepositScreen Slow-route ERC-20 deposit', () => {
  const EVM_WALLET = '0x00000000000000000000000000000000000000e1';
  const L1_BRIDGE = '0x00000000000000000000000000000000000000b2';
  const WBTC = '0x00000000000000000000000000000000000000d1';
  const WBTC_LISTING: AgglayerDepositToken = {
    symbol: 'WBTC',
    contractAddress: WBTC,
    decimals: 8,
    midenFaucetId: '0x00000000000000000000000000f1f1',
    scale: 2
  };
  /** The typed 1.5 at the token's own 8 decimals. */
  const DEPOSIT = 150_000_000n;
  const DECIMALS_SELECTOR = '0x313ce567';

  /** Every balance read answers FUNDED, and the token's `decimals()` answers `decimals`. */
  const answerRpc = (decimals: bigint) => {
    global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      const { params } = JSON.parse(String(init?.body));
      const data: unknown = params?.[0]?.data;
      const value = typeof data === 'string' && data.startsWith(DECIMALS_SELECTOR) ? decimals : FUNDED;
      return { json: async () => ({ result: word(value) }) };
    }) as never;
  };

  const openErc20Route = async (amountButton = 'set-amount') => {
    render(depositScreen(undefined, EVM_WALLET));
    await settle();
    fireEvent.click(screen.getByTestId('open-token-drawer'));
    await settle();
    act(() => mockLastTokenSelect({ kind: 'erc20', contractAddress: WBTC }));
    await settle();
    fireEvent.click(screen.getByTestId(amountButton));
    await settle();
    fireEvent.click(screen.getByTestId('continue'));
    await settle();
    await screen.findByTestId('confirm-route');
  };

  const confirmErc20Deposit = async () => {
    await openErc20Route();
    fireEvent.click(screen.getByTestId('confirm-route'));
    fireEvent.click(await screen.findByTestId('confirm-deposit'));
    await settle();
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockMobileBackHandlers.clear();
    mockAvailability = {};
    mockAgglayerChainId = 11155111;
    mockSnapshot = READY_SNAPSHOT;
    mockNativeReown = false;
    mockDepositTokens = [WBTC_LISTING];
    answerRpc(8n);
    jest.mocked(readEvmErc20Allowance).mockResolvedValue(0n);
    jest.mocked(initiateBridgedReceiveTransaction).mockResolvedValue('bridge-tx');
    mockMutateAsync.mockReset().mockResolvedValue('0xhash');
    jest.mocked(waitForEvmReceipt).mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    Object.assign(epochState, idleEpoch);
    mockDepositTokens = [];
    jest.useRealTimers();
  });

  const openFormWithErc20 = async (contractAddress: `0x${string}`) => {
    render(depositScreen(undefined, EVM_WALLET));
    await settle();
    fireEvent.click(screen.getByTestId('open-token-drawer'));
    await settle();
    act(() => mockLastTokenSelect({ kind: 'erc20', contractAddress }));
    await settle();
  };

  it('keeps the test label on a registered ERC-20 that is the Epoch USDC', async () => {
    mockSnapshot = TESTNET_SNAPSHOT;
    const contractAddress = TEST_EVM_USDC.address.toLowerCase() as `0x${string}`;
    mockDepositTokens = [{ ...WBTC_LISTING, symbol: 'USDC', contractAddress, decimals: 18 }];

    await openFormWithErc20(contractAddress);

    expect(screen.getByTestId('form-token')).toHaveTextContent(/^Test Epoch USDC$/);
  });

  it('keeps the symbol of a registered ERC-20 that is the picked Epoch token but not the USDC', async () => {
    mockSnapshot = TESTNET_SNAPSHOT;
    const WETH = '0x00000000000000000000000000000000000000d2';
    mockDepositTokens = [{ ...WBTC_LISTING, symbol: 'WETH', contractAddress: WETH, decimals: 18 }];
    mockEpochTokens = [
      {
        key: 'WETH',
        address: WETH,
        chainId: TEST_EVM_CHAIN_ID,
        symbol: 'WETH',
        decimals: 18,
        midenFaucetId: '0x00000000000000000000000000f1f2',
        midenSymbol: 'WETH',
        midenDecimals: 8
      }
    ];
    render(depositScreen(undefined, EVM_WALLET));
    await settle();
    fireEvent.click(screen.getByTestId('open-token-drawer'));
    await settle();

    act(() => mockLastTokenSelect({ kind: 'epoch', key: 'WETH' }));
    await settle();

    expect(mockLastErc20Rows).toEqual([expect.objectContaining({ name: 'WETH' })]);
  });

  it('shows the AggLayer payout using the registered receiving asset', async () => {
    await openErc20Route();

    const payouts = JSON.parse(screen.getByTestId('receive-route-payouts').textContent ?? '{}');
    expect(payouts.agglayer).toEqual({ assetId: WBTC_LISTING.midenFaucetId, amount: '1.5', symbol: 'WBTC' });
    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  it('shows the same floored AggLayer payout on Route and Review', async () => {
    await openErc20Route('set-precise-amount');

    const payouts = JSON.parse(screen.getByTestId('receive-route-payouts').textContent ?? '{}');
    fireEvent.click(screen.getByTestId('confirm-route'));
    expect(await screen.findByTestId('review-amount')).toHaveTextContent(/^1\.23456789$/);
    expect({ payout: payouts.agglayer, reviewAmount: screen.getByTestId('review-output').textContent }).toEqual({
      payout: { assetId: WBTC_LISTING.midenFaucetId, amount: '1.234567', symbol: 'WBTC' },
      reviewAmount: '1.234567'
    });
    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  it('shows zero when registered AggLayer delivery precision floors the payout to zero', async () => {
    await openErc20Route('set-sub-delivery-amount');

    const payouts = JSON.parse(screen.getByTestId('receive-route-payouts').textContent ?? '{}');
    expect(payouts.agglayer).toEqual({ assetId: WBTC_LISTING.midenFaucetId, amount: '0', symbol: 'WBTC' });
    fireEvent.click(screen.getByTestId('confirm-route'));
    expect(await screen.findByTestId('review-amount')).toHaveTextContent(/^0\.00000099$/);
    expect(screen.getByTestId('review-output')).toHaveTextContent(/^0$/);
    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  it('approves and bridges a listed ERC-20 at its own decimals and saves its delivery faucet', async () => {
    await confirmErc20Deposit();

    expect(mockMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ address: WBTC, functionName: 'approve', args: [L1_BRIDGE, DEPOSIT] })
    );
    expect(mockMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        address: L1_BRIDGE,
        functionName: 'bridgeAsset',
        args: [77, '0x00000000000000000000000000000000000000a1', DEPOSIT, WBTC, true, '0x']
      })
    );
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'agglayer',
        sourceSymbol: 'WBTC',
        agglayerDelivery: { originToken: WBTC, faucetId: WBTC_LISTING.midenFaucetId, scale: 2 }
      })
    );
  });

  const BALANCE_OF_SELECTOR = '0x70a08231';
  /** The balanceOf reads the screen sent, by token contract. */
  const balanceReads = (contract?: string) =>
    jest.mocked(global.fetch).mock.calls.filter(([, init]) => {
      const { params } = JSON.parse(String((init as RequestInit).body));
      const call = params?.[0];
      return (
        typeof call?.data === 'string' &&
        call.data.startsWith(BALANCE_OF_SELECTOR) &&
        (contract === undefined || call.to === contract)
      );
    }).length;

  // A publish rebuilds the listed token array from the same document: the set is unchanged, so nothing is read again.
  it('reads each ERC-20 balance once across a publish that lists the same tokens', async () => {
    render(depositScreen(undefined, EVM_WALLET));
    await settle();
    expect(balanceReads(WBTC)).toBe(1);

    act(() => publishSnapshot({ ...mockSnapshot, lastFetch: { at: 1, ok: true } }));
    await settle();

    expect(balanceReads(WBTC)).toBe(1);
  });

  const tokenAddress = (index: number): `0x${string}` => `0x${(0xd1 + index).toString(16).padStart(40, '0')}`;

  it('keeps at most four ERC-20 balance reads in flight', async () => {
    mockDepositTokens = Array.from({ length: 6 }, (_, index) => ({
      ...WBTC_LISTING,
      symbol: `T${index}`,
      contractAddress: tokenAddress(index)
    }));
    global.fetch = jest.fn(() => new Promise<Response>(() => undefined)) as never;
    render(depositScreen(undefined, EVM_WALLET));
    await settle();

    expect(balanceReads()).toBe(4);
  });

  it('forwards the RPC timeout through an offered ERC-20 caller signal', async () => {
    jest.useFakeTimers();
    let fetchSignal: AbortSignal | undefined;
    global.fetch = jest.fn((_url: unknown, init?: RequestInit) => {
      const payload: { method?: unknown; params?: unknown[] } = JSON.parse(String(init?.body));
      const call = payload.params?.[0];
      if (
        payload.method === 'eth_call' &&
        typeof call === 'object' &&
        call !== null &&
        'to' in call &&
        call.to === WBTC &&
        'data' in call &&
        typeof call.data === 'string' &&
        call.data.startsWith(BALANCE_OF_SELECTOR)
      ) {
        fetchSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (signal) signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return Promise.resolve({ json: async () => ({ result: word(FUNDED) }) });
    }) as never;
    const advance = (ms: number) =>
      act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });

    render(depositScreen(undefined, EVM_WALLET));
    await advance(0);
    act(() => mockLastTokenSelect({ kind: 'erc20', contractAddress: WBTC }));
    fireEvent.click(screen.getByTestId('set-amount'));
    await advance(0);

    expect(screen.getByTestId('form-balance')).toHaveTextContent(/^loading$/);
    await advance(14_999);
    expect(screen.getByTestId('form-balance')).toHaveTextContent(/^loading$/);
    await advance(1);

    expect(fetchSignal?.aborted).toBe(true);
    expect(screen.getByTestId('form-error')).toHaveTextContent('Request timed out after 15000 ms');
    expect(screen.getByTestId('form-ready')).toHaveTextContent(/^false$/);
    fireEvent.click(screen.getByTestId('continue'));
    await advance(0);
    expect(screen.queryByTestId('confirm-route')).not.toBeInTheDocument();
  });

  // The decimals a token was offered at may be an indexer's: the contract's own decide what 1.5 means, so a token
  // whose contract reports others is refused before any prompt.
  it('refuses an ERC-20 whose contract reports other decimals than it was offered at', async () => {
    answerRpc(18n);

    await confirmErc20Deposit();

    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      expect.objectContaining({ failure: expect.objectContaining({ step: 'precheck_route' }) })
    );
  });
});
