import React from 'react';

import { COMPACT_ADDRESS } from '@epoch-protocol/epoch-intents-sdk';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Dexie from 'dexie';
import { decodeFunctionData, getAddress } from 'viem';

import { AGGLAYER_BRIDGE_ABI } from 'lib/agglayer';
import { readCompactLockConfig } from 'lib/epoch/bridge-in-lock-scan';
import type { BatchCall } from 'lib/evm-relay/batch';
import { RelayApiError, RelayRevertedError, RelayUnknownOutcomeError } from 'lib/evm-relay/errors';
import { type PendingRelayDeposit, savePendingRelayDeposit } from 'lib/evm-relay/pending-deposit';
import type { RelaySendFee, RelaySendHooks } from 'lib/evm-relay/provider';
import type { RelayCheckedQuote } from 'lib/evm-relay/quote';
import type { RelaySource } from 'lib/evm-relay/source';
import type { RelayAccount, RelayJobRef } from 'lib/evm-relay/types';
import { initiateBridgedReceiveTransaction, updateBridgedReceivePhase } from 'lib/miden/activity';
import type { IBridgedReceiveExtraInputs, IBridgedReceivePhase, ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import type { WalletAccount } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { ERC20_APPROVE_ABI } from 'lib/usdcx/constant';
import { readEvmErc20Allowance, waitForEvmReceipt } from 'lib/walletconnect/receipt';
import type { DepositRouteOption } from 'screens/deposit-flow/DepositRoutePicker';
import { WalletType } from 'screens/onboarding/types';

import { legacyBridgeReceiveFixture } from './bridge-receive-test-fixture';
import { EvmBridgeDepositScreen } from './EvmBridgeDepositScreen';
import { NO_FEE_YET } from './near-deposit';
import type { RelayFeeReserveInput } from './useRelayFeeReserve';

const CHAIN_ID = 11155111;
const RELAY = '0x00000000000000000000000000000000000000e5';
/** The executor of the relay entry that the `getRelayChain` mock gives. */
const EXECUTOR = '0x00000000000000000000000000000000000000e1';
const RELAY_SOURCE: RelaySource = { accountPublicKey: 'mtst1account', address: RELAY };
const USDC = '0x00000000000000000000000000000000000000c0';
const L1_BRIDGE = '0x00000000000000000000000000000000000000b2';
/** The Compact of the Epoch lock settings in this suite (`readCompactLockConfig`). */
const COMPACT = '0x00000000000000000000000000000000000000c7';
const NATIVE = '0x0000000000000000000000000000000000000000';
const MINED = `0x${'12'.repeat(32)}`;
const JOB: RelayJobRef = { chainId: CHAIN_ID, id: `0x${'ab'.repeat(32)}`, deadline: 1_900_000_000 };
/** 1.5 ETH. */
const ETH_DEPOSIT = 1_500_000_000_000_000_000n;
/** 1.505 USDC at the 18 decimals the suite gives the configured USDC: what the user types and sends. */
const USDC_DEPOSIT = 1_505_000_000_000_000_000n;
/** The Epoch fee of the suite's allocator: 0.0015 USDC at 18 decimals, on top of the amount out. */
const EPOCH_FEE = 1_500_000_000_000_000n;
/** What arrives for 1.505 USDC sent: 1.5035 USDC at the Miden token's 6 decimals. */
const EPOCH_RECEIVED = 1_503_500n;
const FUNDED = 10n ** 30n;

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key)
  }),
  Trans: ({ i18nKey, values }: { i18nKey: string; values?: Record<string, string> }) => (
    <>{`${i18nKey} ${JSON.stringify(values)}`}</>
  )
}));
jest.mock('@reown/appkit/react', () => ({ useAppKitProvider: () => ({ walletProvider: undefined }) }));
jest.mock('wagmi', () => ({
  useSwitchChain: () => ({ switchChainAsync: jest.fn() }),
  useWriteContract: () => ({ mutateAsync: jest.fn() })
}));

interface MockSnapshot {
  status: 'loading' | 'ready';
  config: {
    network: string;
    'bridge-providers': { epoch: { allocatorUrl: string } };
    supportedEvmChains: {
      source: {
        chainId: number;
        bridges: { agglayer: { depositEnabled: boolean }; epoch: { depositEnabled: boolean } };
      };
    };
  } | null;
  lastFetch: null;
}
const SNAPSHOT: MockSnapshot = {
  status: 'ready',
  config: {
    network: 'testnet',
    'bridge-providers': { epoch: { allocatorUrl: 'https://allocator.test' } },
    supportedEvmChains: {
      source: { chainId: CHAIN_ID, bridges: { agglayer: { depositEnabled: true }, epoch: { depositEnabled: true } } }
    }
  },
  lastFetch: null
};
let mockSnapshot: MockSnapshot = SNAPSHOT;
let mockFastAvailability: { state: 'loading' | 'available' | 'unavailable' } = { state: 'available' };
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => {
    mockUseVersion();
    return mockSnapshot;
  },
  useFeatureAvailability: () => {
    mockUseVersion();
    return mockFastAvailability;
  }
}));
jest.mock('lib/remote-config/values', () => {
  const chainId = 11155111;
  const usdc = '0x00000000000000000000000000000000000000c0';
  const hasConfig = (snapshot: unknown): boolean =>
    snapshot === undefined || (snapshot as { config?: unknown }).config !== null;
  return {
    selectNativeEthFaucet: () => undefined,
    selectNativeEthToken: () => undefined,
    selectAgglayerRecoveryConfig: (snapshot: unknown) =>
      hasConfig(snapshot)
        ? {
            chainId,
            contractAddress: '0x00000000000000000000000000000000000000b2',
            midenBridgeId: '0x3b66e20b5088f25133b69216484652',
            indexerUrl: 'https://indexer.test',
            rollupId: 77,
            evmNetworkId: 0
          }
        : undefined,
    selectAgglayerChain: (snapshot: unknown, wanted?: number) =>
      hasConfig(snapshot) && (wanted === undefined || wanted === chainId)
        ? { chainId, bridges: { agglayer: { contractAddress: '0x00000000000000000000000000000000000000b2' } } }
        : null,
    selectEvmUsdc: () => ({ address: usdc, symbol: 'USDC', decimals: 18, chainId }),
    selectEpochDepositTokens: (snapshot: unknown, wanted: number) =>
      hasConfig(snapshot) && wanted === chainId
        ? [
            {
              key: 'USDC',
              address: usdc,
              chainId,
              symbol: 'USDC',
              decimals: 18,
              midenFaucetId: 'usdc-faucet',
              midenSymbol: 'USDC',
              midenDecimals: 6
            }
          ]
        : [],
    selectAgglayerDepositTokens: () => [],
    selectAgglayerRegistryToken: () => null,
    selectBridgeInMaxBalanceUsd: () => null,
    // The relay entry of the chain: a fee limit of 0.05 USD for one relay, and the executor (`EXECUTOR`).
    getRelayChain: () => ({
      chainId,
      maxFeeMicroUsd: 50_000,
      executor: '0x00000000000000000000000000000000000000e1'
    })
  };
});
jest.mock('lib/remote-config/token-labels', () => ({
  ...jest.requireActual('lib/remote-config/token-labels'),
  evmUsdcLabel: (_snapshot: unknown, symbol: string) => symbol,
  // The name of what an Epoch deposit arrives as: the symbol of its Miden faucet, with no testnet label here.
  epochArrivingTokenName: (_snapshot: unknown, token: { midenSymbol: string }) => token.midenSymbol
}));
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
jest.mock('lib/agglayer/token-holdings', () => ({ readErc20Holdings: async () => [] }));
jest.mock('lib/epoch/bridge-in-lock-scan', () => ({
  compactLockId: () => 42n,
  readCompactLockConfig: jest.fn().mockResolvedValue({
    chainId: 11155111,
    compact: '0x00000000000000000000000000000000000000c7',
    allocator: '0x0000000000000000000000000000000000000003',
    resetPeriod: 2,
    scope: 0
  }),
  readCompactLockState: jest.fn().mockResolvedValue({ withdrawal: { status: 'Disabled' } })
}));
jest.mock('lib/epoch/bridge-in-recovery', () => ({
  LockedDepositError: class extends Error {},
  isRelaySponsor: () => true,
  cancelLockWithdrawal: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('use-debounce', () => ({ useDebounce: (value: unknown) => [value] }));
// The phone layout unless a case takes the extension one.
let mockExtension = false;
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  // Modules read it on load, before this suite's variables exist.
  isExtension: () => {
    try {
      return mockExtension;
    } catch {
      return false;
    }
  }
}));
jest.mock('app/hooks/useMidenFaucetId', () => ({ __esModule: true, default: () => 'native-faucet' }));

// The cap verdict a case sets: clear unless a case moves it.
let mockCapVerdict: { state: string; capUsd?: number; heldUsd?: number; depositUsd?: number } = {
  state: 'clear',
  capUsd: 1000,
  heldUsd: 0,
  depositUsd: 1
};
jest.mock('./bridge-in-balance-cap', () => ({
  depositTokenPrice: () => ({ priceUsd: 1, pending: false }),
  useBridgeInBalanceCap: () => mockCapVerdict
}));

// Each change to a mock that a hook reads re-renders its readers.
const mockListeners = new Set<() => void>();
let mockVersion = 0;
const mockBump = () => {
  mockVersion += 1;
  mockListeners.forEach(listener => listener());
};
// Called only from the mocked hooks below, on every render of their readers. The `mock` prefix lets the hoisted
// module factories reach it.
const mockUseVersion = () => {
  const react = jest.requireActual<typeof import('react')>('react');
  return react.useSyncExternalStore(
    (listener: () => void) => {
      mockListeners.add(listener);
      return () => {
        mockListeners.delete(listener);
      };
    },
    () => mockVersion
  );
};

interface MockEpochState {
  status: string;
  flow: string | null;
  quote: {
    params: { minTokenOut: string; tokenInAmount?: string; sourceChainId?: number };
    quoteResult: { tokenIn: string; tokenOut: string };
  } | null;
  error: string | null;
  compactWatchClosed: boolean;
  quoteEVMToMiden: jest.Mock;
  quoteEVMToMidenSend: jest.Mock;
  executeEVMToMiden: jest.Mock;
  poll: jest.Mock;
  reset: jest.Mock;
}
const mockEpochState: MockEpochState = {
  status: 'idle',
  flow: null,
  quote: null,
  error: null,
  compactWatchClosed: false,
  quoteEVMToMiden: jest.fn(),
  quoteEVMToMidenSend: jest.fn(),
  executeEVMToMiden: jest.fn(),
  poll: jest.fn(),
  reset: jest.fn()
};
/** What the Epoch route would deliver while it is not chosen, for the list of routes only. */
const mockPreviewEpoch = jest.fn();
jest.mock('lib/epoch/send-preview', () => ({
  previewRelaySendQuote: (params: { tokenInAmount: string }) => mockPreviewEpoch(params)
}));
jest.mock('lib/epoch', () => ({
  MIDEN_DESTINATION_CHAIN_ID: 1,
  evmToMidenMinTokenOut:
    jest.requireActual<typeof import('lib/epoch/bridge')>('lib/epoch/bridge').evmToMidenMinTokenOut,
  useEpochStore: Object.assign(
    (selector: (s: MockEpochState) => unknown) => {
      mockUseVersion();
      return selector(mockEpochState);
    },
    { getState: () => mockEpochState }
  )
}));
/** What the mock allocator answers when the fee takes all of the deposit. */
const NO_QUOTE = "A quote isn't available for this intent";
/**
 * The allocator's forward quote: for a deposit of `tokenInAmount` (18 decimals) what arrives is that deposit less a flat
 * `fee`, at 6 decimals, rounded down. Every quote is a new object with the params it was asked for, and its floor as
 * `minTokenOut`. A fee that takes all of the deposit fails the quote, as the allocator refuses it.
 */
const quoteWith = (fee: bigint) => {
  mockEpochState.quoteEVMToMidenSend.mockImplementation(
    async (params: { tokenInAmount: string; sourceChainId: number }) => {
      const out = (BigInt(params.tokenInAmount) - fee) / 10n ** 12n;
      if (out <= 0n) {
        Object.assign(mockEpochState, { status: 'failed', flow: 'evm-to-miden', quote: null, error: NO_QUOTE });
        mockBump();
        return;
      }
      const minTokenOut = out.toString();
      Object.assign(mockEpochState, {
        status: 'quoted',
        flow: 'evm-to-miden',
        error: null,
        quote: {
          params: { ...params, minTokenOut },
          quoteResult: { tokenIn: params.tokenInAmount, tokenOut: minTokenOut }
        }
      });
      mockBump();
    }
  );
};

const mockReportUserVisibleError = jest.fn();
jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual('lib/telemetry/user-visible-error'),
  reportUserVisibleError: (...args: unknown[]) => mockReportUserVisibleError(...args)
}));
jest.mock('lib/miden/activity', () => ({
  initiateBridgedReceiveTransaction: jest.fn(),
  updateBridgedReceivePhase: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticSelection: jest.fn(),
  hapticSuccess: jest.fn()
}));
let mockBackHandler: () => boolean = () => false;
jest.mock('lib/mobile/useMobileBackHandler', () => ({
  // The page's own handler; the list of routes registers in the overlay tier.
  useMobileBackHandler: (handler: () => boolean, _deps: unknown[], options?: { overlay?: boolean }) => {
    if (!options?.overlay) mockBackHandler = handler;
  }
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getTestNetworkNameKey: () => 'testnet'
}));
jest.mock('components/NetworkModeSheet', () => ({ NetworkModeSheet: () => null }));
jest.mock('lib/walletconnect/fees', () => ({ readNativeFeeFields: async () => ({}) }));
// A relay source has no external wallet: the reviewed-wallet check never reads the connection.
jest.mock('lib/epoch/client', () => ({
  getEvmConnection: async () => {
    throw new Error('A relay deposit read the external wallet connection');
  }
}));
jest.mock('lib/walletconnect/native', () => ({
  isNativeReownAvailable: () => true,
  NativeReown: { sendTransaction: jest.fn() },
  NativeSessionChainNotApprovedError: class extends Error {},
  prepareNativeSessionChain: jest.fn().mockResolvedValue(undefined),
  unwrapNativeResult: (value: unknown) => value
}));
jest.mock('lib/walletconnect/receipt', () => ({
  EvmTransactionRevertedError: jest.requireActual('lib/walletconnect/receipt').EvmTransactionRevertedError,
  waitForEvmReceipt: jest.fn().mockResolvedValue(undefined),
  readEvmErc20Allowance: jest.fn()
}));
jest.mock('lib/walletconnect/config', () => ({
  ...jest.requireActual('lib/walletconnect/config'),
  DEFAULT_CHAIN_ID: 11155111,
  SUPPORTED_CHAINS: [{ id: 11155111 }],
  getChain: () => ({ rpcUrl: 'https://rpc.test', name: 'Sepolia' })
}));

const mockRelaySendCalls = jest.fn<Promise<string>, [BatchCall[], RelaySendHooks]>();
const mockBuildRelayProvider = jest.fn((_source: RelaySource, _chainId: number, hooks: RelaySendHooks = {}) => ({
  sendCalls: (calls: BatchCall[]) => mockRelaySendCalls(calls, hooks)
}));
jest.mock('lib/evm-relay/source', () => ({
  relayServesChain: (chainId: number) => chainId === 11155111,
  buildRelayProvider: (source: RelaySource, chainId: number, hooks?: RelaySendHooks) =>
    mockBuildRelayProvider(source, chainId, hooks),
  findRelaySource: () => null,
  relaySourceOf: () => null
}));

// `deduct` mode: the highest fee of one relay at the wallet's price (`useRelayFeeReserve`), and the relay's quote.
// A case that sets `mockRealReserve` runs the real hook, with the price, the chain config and the estimate below.
let mockReservePerRelay = 0n;
let mockReserveStatus: 'ready' | 'unavailable' = 'ready';
let mockRealReserve = false;
// The pricing of a pending deposit is tried again after a short time in this suite. `mockClockAheadMs` moves the
// clock that judges the age of the exact fees, so a case can make them too old for the start.
let mockClockAheadMs = 0;
jest.mock('./relay-arrival-fee', () => {
  const actual = jest.requireActual<typeof import('./relay-arrival-fee')>('./relay-arrival-fee');
  return {
    ...actual,
    ARRIVAL_PRICING_RETRY_MS: 20,
    arrivalPricingStale: (pricing: Parameters<typeof actual.arrivalPricingStale>[0], nowMs: number) =>
      actual.arrivalPricingStale(pricing, nowMs + mockClockAheadMs)
  };
});
jest.mock('./useRelayFeeReserve', () => {
  const actual = jest.requireActual<typeof import('./useRelayFeeReserve')>('./useRelayFeeReserve');
  return {
    useRelayFeeReserve: (input: RelayFeeReserveInput) => {
      // The real hook runs in every case, so the hooks keep one order; only a real case lets it ask for estimates.
      const real = actual.useRelayFeeReserve({ ...input, active: input.active && mockRealReserve });
      if (mockRealReserve) return real;
      if (input.gasMode !== 'deduct') return { status: 'off', perRelay: { agglayer: 0n, epoch: 0n, usdcx: 0n } };
      const units = mockReserveStatus === 'ready' ? mockReservePerRelay : 0n;
      return { status: mockReserveStatus, perRelay: { agglayer: units, epoch: units, usdcx: units } };
    }
  };
});
let mockPriceMicroUsd: bigint | undefined;
jest.mock('lib/evm-relay/fee-price', () => ({
  readRelayFeeTokenPriceMicroUsd: async () =>
    mockPriceMicroUsd === undefined
      ? { ok: false, cause: 'price_missing' }
      : { ok: true, priceMicroUsd: mockPriceMicroUsd }
}));
const mockQuoteRelayFee = jest.fn();
const mockEstimateRelayFee = jest.fn();
jest.mock('lib/evm-relay/quote', () => ({
  ...jest.requireActual('lib/evm-relay/quote'),
  quoteRelayFee: (...args: unknown[]) => mockQuoteRelayFee(...args),
  estimateRelayFee: (...args: unknown[]) => mockEstimateRelayFee(...args)
}));

// The relay's view of the address: the balance of the deposit's token and the gas mode.
let mockRelayBalance: bigint | null = null;
let mockRelayMode: 'sponsor' | 'deduct' = 'sponsor';
const setRelayBalance = (balance: bigint | null) =>
  act(async () => {
    mockRelayBalance = balance;
    mockBump();
  });
// The deposits whose arrival the screen read (`GET /v1/account`), by render: null reads nothing.
const mockArrivalReads: Array<PendingRelayDeposit | null> = [];
let mockArrivalError: unknown;
jest.mock('lib/evm-relay/use-deposit-arrival', () => {
  const actual = jest.requireActual<typeof import('lib/evm-relay/use-deposit-arrival')>(
    'lib/evm-relay/use-deposit-arrival'
  );
  return {
    depositArrivalOf: actual.depositArrivalOf,
    useDepositArrival: (deposit: PendingRelayDeposit | null) => {
      mockUseVersion();
      mockArrivalReads.push(deposit);
      if (deposit === null) {
        return { state: 'waiting', balance: null, needsAuthorization: null, mode: null, error: undefined };
      }
      return {
        ...actual.depositArrivalOf(mockRelayBalance, BigInt(deposit.amountBaseUnits)),
        needsAuthorization: false,
        mode: mockRelayMode,
        error: mockArrivalError
      };
    }
  };
});
// No relay account read may run before the address step: the screen reads it only through `useDepositArrival`.
const mockFetchRelayAccount = jest.fn();
jest.mock('lib/evm-relay/client', () => ({
  ...jest.requireActual('lib/evm-relay/client'),
  fetchRelayAccount: (...args: unknown[]) => mockFetchRelayAccount(...args)
}));

// The pending deposits of the account, in memory; the claim takes one out as the storage one does.
let mockPending: PendingRelayDeposit[] = [];
const mockStartTurns = new Map<string, Promise<void>>();
let mockNextId = 0;
jest.mock('lib/evm-relay/pending-deposit', () => ({
  parsePendingRelayDeposit: jest.requireActual<typeof import('lib/evm-relay/pending-deposit')>(
    'lib/evm-relay/pending-deposit'
  ).parsePendingRelayDeposit,
  createPendingRelayDepositId: () => {
    mockNextId += 1;
    return `pending-${mockNextId}`;
  },
  savePendingRelayDeposit: jest.fn(async (deposit: PendingRelayDeposit) => {
    mockPending = [deposit, ...mockPending.filter(entry => entry.id !== deposit.id)];
  }),
  removePendingRelayDeposit: jest.fn(async (_account: string, id: string) => {
    mockPending = mockPending.filter(entry => entry.id !== id);
  }),
  readPendingRelayDeposits: async () => mockPending
}));
jest.mock('./relay-deposit-record', () => ({
  ...jest.requireActual('./relay-deposit-record'),
  // The start of a pending deposit over the stored list of this suite: the starts of one deposit run one after the
  // other (the turn of the real one), and the record stays until the start made a row.
  startPendingRelayDeposit: jest.fn(
    (_account: string, id: string, start: (deposit: PendingRelayDeposit) => Promise<boolean>) => {
      const turn = (mockStartTurns.get(id) ?? Promise.resolve()).then(async () => {
        const deposit = mockPending.find(entry => entry.id === id);
        if (deposit === undefined) return 'gone';
        if (!(await start(deposit))) return 'not-started';
        mockPending = mockPending.filter(entry => entry.id !== id);
        return 'started';
      });
      mockStartTurns.set(
        id,
        turn.then(
          () => undefined,
          () => undefined
        )
      );
      return turn;
    }
  )
}));

// The tracked row, as `useTransactionRow` and the open-job read see it.
let mockRow: ITransaction | undefined;
const setRow = (
  phase: IBridgedReceivePhase,
  extra: Partial<IBridgedReceiveExtraInputs> = {},
  credited?: Pick<ITransaction, 'amount' | 'faucetId'>
) =>
  act(async () => {
    const args = jest.mocked(initiateBridgedReceiveTransaction).mock.calls.at(-1)?.[0];
    if (!args) throw new Error('no row was created');
    const row = legacyBridgeReceiveFixture(args, 'bridge-tx');
    Object.assign(row.extraInputs, { phase, ...extra });
    mockRow = { ...row, ...credited };
    mockBump();
  });
jest.mock('screens/generating-transaction/useTransactionRow', () => ({
  useTransactionRow: (txId: string) => {
    mockUseVersion();
    return { row: mockRow?.id === txId ? mockRow : undefined, loaded: true };
  }
}));
jest.mock('lib/dexie-live-query', () => ({
  subscribeToLiveQuery: (_query: unknown, observer: { next: (row: ITransaction | undefined) => void }) => {
    const listener = () => observer.next(mockRow);
    listener();
    mockListeners.add(listener);
    return () => {
      mockListeners.delete(listener);
    };
  }
}));

jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId }: { faucetId: string | undefined }) => <span data-testid={`logo-${faucetId}`} />
}));
jest.mock('components/NetworkChip', () => ({
  NetworkLogo: ({ network }: { network?: string }) => <span data-testid={`network-${network}`} />
}));
jest.mock('components/QRCode', () => ({
  QRCode: ({ address }: { address: string }) => <span data-testid="qr" data-value={address} />
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}));

const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`;
/** Every RPC balance read answers `balance`. */
const answerBalance = (balance: bigint) => {
  global.fetch = jest.fn().mockResolvedValue({ json: async () => ({ result: word(balance) }) });
};

const midenAccount: WalletAccount = {
  publicKey: 'mtst1account',
  name: 'Account 1',
  isPublic: true,
  type: WalletType.OnChain,
  hdIndex: 0,
  authScheme: 'falcon'
};

const settle = () =>
  act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });

const onClose = jest.fn();
const onExit = jest.fn();
// The chains that the relay service serves (`GET /v1/chains`), as the Deposit flow gives them.
let mockServedChains: readonly number[] | undefined = [CHAIN_ID];
const relayScreen = (pendingDepositId?: string) => (
  <EvmBridgeDepositScreen
    evmAddress={RELAY}
    relaySource={RELAY_SOURCE}
    relayServedChains={mockServedChains}
    // The flow reads the same gas mode from the service as the arrival read gives.
    relayGasMode={mockRelayMode}
    midenAccount={midenAccount}
    onClose={onClose}
    onExit={onExit}
    pendingDepositId={pendingDepositId}
  />
);
const renderRelay = async (pendingDepositId?: string) => {
  const view = render(relayScreen(pendingDepositId));
  await settle();
  return view;
};

const typeAmount = async (value: string) => {
  fireEvent.change(screen.getByTestId('deposit-amount-input'), { target: { value } });
  await settle();
};
const pickUsdc = async () => {
  fireEvent.click(screen.getByTestId('deposit-token-selector'));
  fireEvent.click(screen.getByTestId(`deposit-token-${CHAIN_ID}:EPOCH_USDC`));
  await settle();
};
const toAddress = async () => {
  fireEvent.click(screen.getByTestId('deposit-amount-review'));
  await settle();
  fireEvent.click(screen.getByTestId('deposit-review-confirm'));
  await settle();
};
const sentCalls = (): BatchCall[] => mockRelaySendCalls.mock.calls[0]?.[0] ?? [];
const failedWrites = () => jest.mocked(updateBridgedReceivePhase).mock.calls.filter(([, phase]) => phase === 'failed');
// As the relay provider does: the fee of the send (`feeFor`, `deduct` mode) comes first, and its throw sends nothing.
const reviewedFees: bigint[] = [];
const relayAnswers = (outcome: () => Promise<string>, events: string[] = []) =>
  mockRelaySendCalls.mockImplementation(async (calls, hooks) => {
    if (hooks.feeFor !== undefined) reviewedFees.push((await hooks.feeFor(calls)).amount);
    await hooks.beforeSign?.();
    await hooks.onJob?.(JOB);
    events.push('post');
    return outcome();
  });

/** A stored deposit of 1.5 ETH on Agglayer, as the slide saves it. */
const storedEthDeposit = (id = 'stored-1'): PendingRelayDeposit => ({
  id,
  accountPublicKey: 'mtst1account',
  address: RELAY,
  chainId: CHAIN_ID,
  route: 'agglayer',
  token: { address: NATIVE, symbol: 'ETH', decimals: 18 },
  amount: '1.5',
  amountBaseUnits: ETH_DEPOSIT.toString(),
  outputAmount: '1.5',
  outputSymbol: 'ETH',
  createdAt: 1,
  form: { tokenKind: 'ETH', tokenId: '', chainId: String(CHAIN_ID), route: 'agglayer', amount: '1.5' }
});

let restoreLookup: () => void = () => undefined;
beforeEach(() => {
  jest.clearAllMocks();
  mockPending = [];
  mockNextId = 0;
  mockRow = undefined;
  mockRelayBalance = null;
  mockRelayMode = 'sponsor';
  mockClockAheadMs = 0;
  mockReservePerRelay = 0n;
  mockReserveStatus = 'ready';
  mockRealReserve = false;
  mockPriceMicroUsd = undefined;
  reviewedFees.length = 0;
  mockArrivalReads.length = 0;
  mockArrivalError = undefined;
  mockServedChains = [CHAIN_ID];
  mockExtension = false;
  mockSnapshot = SNAPSHOT;
  mockFastAvailability = { state: 'available' };
  mockCapVerdict = { state: 'clear', capUsd: 1000, heldUsd: 0, depositUsd: 1 };
  Object.assign(mockEpochState, { status: 'idle', flow: null, quote: null, error: null });
  quoteWith(EPOCH_FEE);
  answerBalance(FUNDED);
  jest.mocked(initiateBridgedReceiveTransaction).mockResolvedValue('bridge-tx');
  jest.mocked(readEvmErc20Allowance).mockResolvedValue(0n);
  mockPreviewEpoch.mockReset().mockResolvedValue(1_400_000n);
  jest.mocked(waitForEvmReceipt).mockResolvedValue(undefined);
  relayAnswers(async () => MINED);
  const get = Repo.transactions.get.bind(Repo.transactions);
  const lookup = jest.spyOn(Repo.transactions, 'get').mockImplementation(key => {
    const args = jest.mocked(initiateBridgedReceiveTransaction).mock.calls.at(-1)?.[0];
    if (typeof key !== 'string') return get(key);
    if (key === 'bridge-tx' && args) return Dexie.Promise.resolve(legacyBridgeReceiveFixture(args, key));
    return Dexie.Promise.resolve(mockRow?.id === key ? mockRow : undefined);
  });
  restoreLookup = () => lookup.mockRestore();
});
// jsdom has no scrollIntoView, which the network pills call to keep the chosen one on screen.
Element.prototype.scrollIntoView = jest.fn();

afterEach(() => {
  restoreLookup();
  cleanup();
});

describe('EvmBridgeDepositScreen from a relay source: amount, review and address', () => {
  it('opens on the amount step with the relay token and its receipt', async () => {
    await renderRelay();

    expect(screen.getByRole('heading', { name: 'depositFlowTitle' })).toBeInTheDocument();
    expect(screen.getByTestId('deposit-token-selector')).toHaveAccessibleName(
      'depositFlowTokenOnNetworkChange {"token":"ETH","network":"Sepolia"}'
    );
    expect(screen.getByTestId('deposit-receipt-fee')).toHaveTextContent('none');
    expect(screen.getByTestId('deposit-receipt-route')).toHaveTextContent('depositFlowRouteAgglayer');
    expect(screen.queryByTestId('deposit-route-change')).not.toBeInTheDocument();
    expect(screen.getByTestId('deposit-receipt-arrival')).toHaveTextContent('depositFlowArrivesAgglayer');
    expect(screen.getByTestId('deposit-receipt-gas')).toHaveTextContent('depositFlowPaidByBread');
    expect(screen.getByTestId('deposit-amount-review')).toBeDisabled();
    await typeAmount('1.5');
    expect(screen.getByTestId('deposit-receipt-total-amount')).toHaveTextContent('1.5 ETH');
    expect(screen.getByTestId('deposit-amount-review')).toBeEnabled();
  });

  it('holds Review and shows the cap notice over the cap', async () => {
    mockCapVerdict = { state: 'exceeded', capUsd: 1232, heldUsd: 1300, depositUsd: 2 };
    await renderRelay();
    await typeAmount('1.5');

    expect(screen.getByTestId('deposit-cap-notice')).toBeInTheDocument();
    expect(screen.getByTestId('deposit-amount-review')).toBeDisabled();
  });

  it('saves the pending deposit on the slide and shows the address', async () => {
    await renderRelay();
    await typeAmount('1.5');
    await toAddress();

    expect(mockPending).toEqual([
      expect.objectContaining({
        id: 'pending-1',
        address: RELAY,
        chainId: CHAIN_ID,
        route: 'agglayer',
        token: { address: NATIVE, symbol: 'ETH', decimals: 18 },
        amount: '1.5',
        amountBaseUnits: ETH_DEPOSIT.toString(),
        outputAmount: '1.5',
        form: { tokenKind: 'ETH', tokenId: '', chainId: String(CHAIN_ID), route: 'agglayer', amount: '1.5' }
      })
    ]);
    expect(screen.getByRole('heading', { name: 'depositFlowDetailsTitle' })).toBeInTheDocument();
    expect(screen.getByTestId('deposit-address-lines')).toHaveTextContent(getAddress(RELAY));
    expect(screen.getByTestId('deposit-address-amount')).toHaveTextContent('1.5');
    expect(screen.getByTestId('deposit-address-waiting')).toHaveTextContent('depositFlowWaitingTitle');
    // Sepolia has no wallet link mapping, so Open wallet is not offered.
    expect(screen.queryByTestId('deposit-address-open-wallet')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('deposit-address-qr'));
    expect(screen.getByTestId('qr')).toHaveAttribute('data-value', getAddress(RELAY));
  });

  it('opens on a stored deposit with its form state', async () => {
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');

    expect(screen.getByTestId('deposit-address-details')).toBeInTheDocument();
    expect(screen.getByTestId('deposit-address-amount')).toHaveTextContent('1.5');
    fireEvent.click(screen.getByTestId('page-back'));
    await settle();
    expect(screen.getByRole('heading', { name: 'depositFlowReviewTitle' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('page-close'));
    await settle();
    expect(screen.getByTestId('deposit-amount-input')).toHaveValue('1.5');
  });

  it('shows the same deposit details step in the extension', async () => {
    mockExtension = true;
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');

    expect(screen.getByRole('heading', { name: 'depositFlowDetailsTitle' })).toBeInTheDocument();
    expect(screen.getByTestId('deposit-address-details')).toBeInTheDocument();
    expect(screen.getByTestId('deposit-address-amount')).toHaveTextContent('1.5');
    expect(screen.getByTestId('deposit-address-lines')).toHaveTextContent(getAddress(RELAY));
    expect(screen.getByTestId('deposit-address-waiting')).toHaveTextContent('depositFlowWaitingTitle');
    fireEvent.click(screen.getByTestId('deposit-address-qr'));
    expect(screen.getByTestId('qr')).toHaveAttribute('data-value', getAddress(RELAY));
  });

  it('opens on the amount step for an unknown deposit', async () => {
    await renderRelay('missing');

    expect(screen.getByTestId('deposit-amount-input')).toHaveValue('');
    expect(screen.queryByTestId('deposit-address-details')).not.toBeInTheDocument();
  });

  it('removes the deposit on Back and keeps it on Close', async () => {
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    fireEvent.click(screen.getByTestId('page-close'));
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(mockPending).toHaveLength(1);

    fireEvent.click(screen.getByTestId('page-back'));
    await settle();
    expect(mockPending).toEqual([]);
    expect(screen.getByTestId('deposit-review-confirm')).toBeInTheDocument();
  });

  it('goes back one step on the hardware back', async () => {
    await renderRelay();
    await typeAmount('1.5');
    fireEvent.click(screen.getByTestId('deposit-amount-review'));
    await settle();

    act(() => {
      mockBackHandler();
    });
    await settle();
    expect(screen.getByTestId('deposit-amount-input')).toBeInTheDocument();
    act(() => {
      mockBackHandler();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows a partial deposit and reviews what arrived', async () => {
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(500_000_000_000_000_000n);

    expect(screen.getByTestId('deposit-address-partial')).toHaveTextContent(
      'depositFlowPartialTitle {"received":"0.5 ETH","expected":"1.5 ETH"}'
    );
    fireEvent.click(screen.getByTestId('deposit-address-partial-action'));
    await settle();
    expect(mockPending).toEqual([]);
    expect(screen.getByTestId('deposit-review-send')).toHaveTextContent('0.5 ETH');
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
  });

  it('reads no account and no balance of the deposit address before the address step', async () => {
    await renderRelay();
    await pickUsdc();
    await typeAmount('1.505');
    fireEvent.click(screen.getByTestId('deposit-amount-review'));
    await settle();
    expect(screen.getByTestId('deposit-review-confirm')).toBeInTheDocument();

    expect(mockArrivalReads.length).toBeGreaterThan(0);
    expect(mockArrivalReads.every(deposit => deposit === null)).toBe(true);
    expect(mockFetchRelayAccount).not.toHaveBeenCalled();
    // No direct RPC read of the address's token balances either.
    expect(global.fetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('deposit-review-confirm'));
    await settle();
    expect(mockArrivalReads[mockArrivalReads.length - 1]).toEqual(expect.objectContaining({ address: RELAY }));
  });

  it('offers only the chains that the relay service serves', async () => {
    mockServedChains = [];
    await renderRelay();

    expect(screen.getByTestId('deposit-token-selector')).not.toHaveAccessibleName(
      'depositFlowTokenOnNetworkChange {"token":"ETH","network":"Sepolia"}'
    );
    fireEvent.click(screen.getByTestId('deposit-token-selector'));
    expect(screen.queryByTestId(`deposit-token-${CHAIN_ID}:ETH`)).not.toBeInTheDocument();
  });

  it.each<[string, readonly number[] | undefined, unknown]>([
    ['the service list leaves it out', [1], undefined],
    ['the relay answers unsupported_chain', undefined, new RelayApiError('unsupported_chain', 400, 'unsupported')]
  ])('fails a pending deposit on a chain that is not served when %s', async (_case, chains, error) => {
    mockServedChains = chains;
    mockArrivalError = error;
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);

    expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('depositFlowChainNotServed');
    expect(screen.queryByTestId('deposit-address-waiting')).not.toBeInTheDocument();
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    expect(mockPending.map(entry => entry.id)).toEqual(['stored-1']);
  });
});

describe('EvmBridgeDepositScreen from a relay source: the start of the bridge', () => {
  it('starts once when the funds arrive, removes the deposit and follows the row', async () => {
    mockPending = [storedEthDeposit()];
    const view = await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);

    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'agglayer', sourceAddress: RELAY })
    );
    expect(mockPending).toEqual([]);
    expect(screen.getByTestId('deposit-processing')).toBeInTheDocument();
    await setRelayBalance(FUNDED);
    view.rerender(relayScreen('stored-1'));
    await settle();
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
    expect(mockRelaySendCalls).toHaveBeenCalledTimes(1);
  });

  it('keeps the pending deposit stored until its row exists', async () => {
    mockPending = [storedEthDeposit()];
    const storedAtRow: string[][] = [];
    jest.mocked(initiateBridgedReceiveTransaction).mockImplementationOnce(async () => {
      storedAtRow.push(mockPending.map(entry => entry.id));
      return 'bridge-tx';
    });
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);

    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ pendingRelayDepositId: 'stored-1' })
    );
    // A page that ends while the row is written leaves the record for the next open.
    expect(storedAtRow).toEqual([['stored-1']]);
    expect(mockPending).toEqual([]);
    expect(screen.getByTestId('deposit-processing')).toBeInTheDocument();
  });

  it('opens the tracked deposit when its pending record is still present', async () => {
    const pending = storedEthDeposit();
    mockPending = [pending];
    mockRow = legacyBridgeReceiveFixture(
      {
        accountId: pending.accountPublicKey,
        amount: ETH_DEPOSIT,
        faucetId: '',
        provider: 'agglayer',
        sourceAddress: pending.address,
        sourceChainId: pending.chainId,
        sourceAmount: pending.amount,
        sourceSymbol: pending.token.symbol
      },
      pending.id
    );

    await renderRelay(pending.id);

    expect(screen.getByTestId('deposit-processing')).toBeInTheDocument();
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
  });

  it('clears a stale pending record when its tracked deposit settles after opening', async () => {
    const pending = storedEthDeposit();
    mockPending = [pending];
    mockRow = legacyBridgeReceiveFixture(
      {
        accountId: pending.accountPublicKey,
        amount: ETH_DEPOSIT,
        faucetId: '',
        provider: 'agglayer',
        sourceAddress: pending.address,
        sourceChainId: pending.chainId,
        sourceAmount: pending.amount,
        sourceSymbol: pending.token.symbol
      },
      pending.id
    );
    await renderRelay(pending.id);
    expect(mockPending).toEqual([pending]);

    act(() => {
      mockRow = mockRow && { ...mockRow, extraInputs: { ...mockRow.extraInputs, phase: 'received' } };
      mockBump();
    });
    await settle();

    expect(mockPending).toEqual([]);
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
  });

  it('does not start again on a remount or on a second open page', async () => {
    mockPending = [storedEthDeposit()];
    mockRelayBalance = ETH_DEPOSIT;
    const first = render(relayScreen('stored-1'));
    const second = render(relayScreen('stored-1'));
    await settle();
    await settle();

    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
    first.unmount();
    second.unmount();
    await renderRelay('stored-1');
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('deposit-amount-input')).toBeInTheDocument();
  });

  it('keeps the deposit and shows the failure when no row is created', async () => {
    jest.mocked(initiateBridgedReceiveTransaction).mockRejectedValueOnce(new Error('db closed'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);

    expect(mockPending.map(entry => entry.id)).toEqual(['stored-1']);
    expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('depositFlowStartFailedTitle');
    expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('db closed');
    expect(mockRelaySendCalls).not.toHaveBeenCalled();
  });

  it('shows the cap failure when the funds arrive over the cap', async () => {
    mockCapVerdict = { state: 'exceeded', capUsd: 1232, heldUsd: 1300, depositUsd: 2 };
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);

    expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('bridgeDepositBalanceCapExceeded');
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
  });

  it('sends native ETH as the value of the one relay call, with no allowance read', async () => {
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();

    expect(readEvmErc20Allowance).not.toHaveBeenCalled();
    expect(sentCalls()).toHaveLength(1);
    // `sponsor` mode: no fee hook, and the deposit is the whole typed amount.
    expect(mockRelaySendCalls.mock.calls[0]?.[1].feeFor).toBeUndefined();
    expect(mockQuoteRelayFee).not.toHaveBeenCalled();
    const [deposit] = sentCalls();
    expect(deposit).toMatchObject({ to: L1_BRIDGE, value: ETH_DEPOSIT });
    expect(decodeFunctionData({ abi: AGGLAYER_BRIDGE_ABI, data: deposit?.data ?? '0x' }).args).toEqual([
      77,
      '0x00000000000000000000000000000000000000A1',
      ETH_DEPOSIT,
      NATIVE,
      true,
      '0x'
    ]);
    expect(updateBridgedReceivePhase).toHaveBeenCalledWith('bridge-tx', 'delivering', { evmTxHash: MINED });
  });

  it('sends the approval and the Agglayer deposit of the Epoch USDC as one relay batch', async () => {
    await renderRelay();
    await pickUsdc();
    fireEvent.click(screen.getByTestId('deposit-route-change'));
    fireEvent.click(screen.getByTestId('deposit-route-agglayer'));
    await settle();
    await typeAmount('1.505');
    await toAddress();
    await setRelayBalance(USDC_DEPOSIT);
    await settle();

    const [approve, deposit] = sentCalls();
    expect(sentCalls()).toHaveLength(2);
    expect(approve).toMatchObject({ to: USDC, value: 0n });
    expect(decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: approve?.data ?? '0x' }).args).toEqual([
      L1_BRIDGE,
      USDC_DEPOSIT
    ]);
    expect(deposit).toMatchObject({ to: L1_BRIDGE, value: 0n });
    expect(readEvmErc20Allowance).toHaveBeenCalledWith(USDC, RELAY, L1_BRIDGE, CHAIN_ID);
  });

  it('stores the relay job on the row before the POST', async () => {
    const events: string[] = [];
    jest.mocked(updateBridgedReceivePhase).mockImplementation(async (_id, _phase, extra) => {
      if (extra?.relayJob) events.push('job');
    });
    relayAnswers(async () => MINED, events);
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();

    expect(updateBridgedReceivePhase).toHaveBeenCalledWith('bridge-tx', 'submitting', { relayJob: JOB });
    expect(events).toEqual(['job', 'post']);
  });

  it('keeps the row open, and signs nothing again, when the relay outcome is not known', async () => {
    relayAnswers(async () => {
      throw new RelayUnknownOutcomeError(JOB);
    });
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();

    expect(mockRelaySendCalls).toHaveBeenCalledTimes(1);
    expect(failedWrites()).toEqual([]);
    expect(waitForEvmReceipt).not.toHaveBeenCalled();
    expect(screen.getByTestId('deposit-processing')).toBeInTheDocument();
  });

  it.each([
    ['a reverted batch', () => new RelayRevertedError(JOB.id, `0x${'34'.repeat(32)}`), 'depositFlowRelayReverted'],
    [
      'a relay refusal',
      () => new RelayApiError('simulation_failed', 409, 'simulation failed'),
      'depositFlowRelayRefused'
    ]
  ])('fails the row with its own message after %s', async (_case, error, message) => {
    relayAnswers(async () => {
      throw error();
    });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();

    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      expect.objectContaining({ error: message, errorId: 'raw_bridge_deposit_failed' })
    );
  });

  it('checks the balance again before the relay signs', async () => {
    mockRelaySendCalls.mockImplementation(async (_calls, hooks) => {
      answerBalance(0n);
      await hooks.beforeSign?.();
      return MINED;
    });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();

    expect(updateBridgedReceivePhase).toHaveBeenCalledWith(
      'bridge-tx',
      'failed',
      expect.objectContaining({ errorId: 'bridgeDepositBalanceTooLow' })
    );
  });

  it('quotes the Epoch deposit again when the funds arrive, then runs it from the relay address', async () => {
    await renderRelay();
    await pickUsdc();
    await typeAmount('1.505');
    // The typed amount is what the user sends: the fee comes out of it, and the rest arrives.
    expect(screen.getByTestId('deposit-receipt-fee')).toHaveTextContent('0.0015 USDC');
    // 1.5035 at the receipt's rounding.
    expect(screen.getByTestId('deposit-receipt-total-amount')).toHaveTextContent('1.5 USDC');
    // One forward quote, of the typed amount as the deposit. The reverse quote of an external wallet is not used.
    expect(mockEpochState.quoteEVMToMidenSend.mock.calls.map(([params]) => params.tokenInAmount)).toEqual([
      USDC_DEPOSIT.toString()
    ]);
    expect(mockEpochState.quoteEVMToMiden).not.toHaveBeenCalled();
    await toAddress();
    expect(mockPending[0]).toEqual(
      expect.objectContaining({
        route: 'epoch',
        amount: '1.505',
        amountBaseUnits: USDC_DEPOSIT.toString(),
        outputAmount: '1.5035',
        token: expect.anything()
      })
    );
    expect(screen.getByTestId('deposit-address-amount')).toHaveTextContent('1.505');
    const quotesBefore = mockEpochState.quoteEVMToMidenSend.mock.calls.length;
    await setRelayBalance(USDC_DEPOSIT);
    await settle();

    // The arrival quote: one forward quote again, of the amount at the address.
    expect(mockEpochState.quoteEVMToMidenSend.mock.calls.length).toBe(quotesBefore + 1);
    expect(mockEpochState.quoteEVMToMidenSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        evmSourceAddress: RELAY,
        sourceChainId: CHAIN_ID,
        tokenInAmount: USDC_DEPOSIT.toString()
      }),
      RELAY
    );
    expect(mockEpochState.quoteEVMToMiden).not.toHaveBeenCalled();
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'epoch',
        sourceAddress: RELAY,
        sourceAmount: '1.505',
        outputAmount: '1.5035',
        amount: EPOCH_RECEIVED
      })
    );
    await waitFor(() => expect(mockEpochState.executeEVMToMiden).toHaveBeenCalledWith('bridge-tx'));
    expect(mockRelaySendCalls).not.toHaveBeenCalled();
  });

  const arriveWithEpochFee = async (arrivalFee: bigint) => {
    await renderRelay();
    await pickUsdc();
    await typeAmount('1.505');
    await toAddress();
    quoteWith(arrivalFee);
    await setRelayBalance(USDC_DEPOSIT);
    await settle();
  };

  it.each<[string, bigint, bigint]>([
    // What arrives for 1.505 sent: 1.504 with the lower fee, 1.5035 as reviewed, 1.4985 within 0.5 % of 1.5035.
    ['a lower fee', EPOCH_FEE - 500_000_000_000_000n, 1_504_000n],
    ['the same fee', EPOCH_FEE, EPOCH_RECEIVED],
    ['a fee within the tolerance', EPOCH_FEE + 5_000_000_000_000_000n, 1_498_500n]
  ])('starts the Epoch deposit at arrival with %s', async (_case, arrivalFee, received) => {
    await arriveWithEpochFee(arrivalFee);

    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'epoch', amount: received })
    );
  });

  it('fails the address step, keeps the deposit and signs nothing when the arrival quote is past the tolerance', async () => {
    await arriveWithEpochFee(EPOCH_FEE + 10_000_000_000_000_000n);

    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('depositFlowTermsChanged');
    expect(mockPending.map(entry => entry.route)).toEqual(['epoch']);
    expect(mockEpochState.executeEVMToMiden).not.toHaveBeenCalled();
  });

  it('says that the route cannot take the amount when the Epoch fee takes the whole amount', async () => {
    await renderRelay();
    await pickUsdc();
    quoteWith(2n * USDC_DEPOSIT);
    await typeAmount('1.505');

    // The allocator refuses a forward quote that gives nothing: the screen points to another route, with no fee.
    expect(screen.getByTestId('deposit-quote-failed')).toHaveTextContent(
      'depositFlowRouteUnavailableChoose {"route":"depositFlowRouteEpoch"}'
    );
    expect(screen.getByTestId('deposit-receipt-fee')).toHaveTextContent('–');
    expect(screen.getByTestId('deposit-amount-review')).toBeDisabled();
  });
});

describe('EvmBridgeDepositScreen from a relay source: deduct gas mode', () => {
  /** The highest fee of one relay: 0.01 ETH, and 0.01 USDC at the suite's 18 decimals. */
  const RESERVE = 10n ** 16n;
  const checkedQuote = (fee: bigint, token: `0x${string}` = NATIVE): RelayCheckedQuote => ({
    chainId: CHAIN_ID,
    token,
    recipient: '0x00000000000000000000000000000000000000fe',
    fee,
    gas: 210_000n,
    sequence: 3n,
    validUntil: 1_900_000_000,
    signature: `0x${'ab'.repeat(65)}`,
    tokenValue: { decimals: 18, priceMicroUsd: 2_000_000_000n }
  });
  const storedDeductEthDeposit = (): PendingRelayDeposit => ({
    ...storedEthDeposit(),
    feeReserveBaseUnits: RESERVE.toString(),
    outputAmount: '1.49'
  });

  beforeEach(() => {
    mockRelayMode = 'deduct';
    mockReservePerRelay = RESERVE;
  });

  it('offers the relay route and shows two fee rows: the fee of the route, and the relay fee reserve', async () => {
    await renderRelay();
    await typeAmount('1.5');

    // Agglayer has no fee of its own, so the bridge fee row says none and the relay fee has its own row.
    expect(screen.getByTestId('deposit-receipt-fee')).toHaveTextContent('none');
    expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('depositFlowRelayFee');
    expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('0.01 ETH');
    expect(screen.queryByTestId('deposit-receipt-gas')).not.toBeInTheDocument();
    expect(screen.getByTestId('deposit-receipt-total-amount')).toHaveTextContent('1.49 ETH');
    expect(screen.getByTestId('deposit-amount-review')).toBeEnabled();
    await toAddress();

    expect(mockPending).toEqual([
      expect.objectContaining({
        amount: '1.5',
        amountBaseUnits: ETH_DEPOSIT.toString(),
        feeReserveBaseUnits: RESERVE.toString(),
        outputAmount: '1.49'
      })
    ]);
    // The address waits for the typed amount: what the user sends.
    expect(screen.getByTestId('deposit-address-amount')).toHaveTextContent('1.5');
  });

  it('holds Review while the reserve takes all of the amount', async () => {
    await renderRelay();
    await typeAmount('0.01');

    expect(screen.getByTestId('deposit-quote-failed')).toHaveTextContent('depositFlowAmountBelowFee');
    expect(screen.getByTestId('deposit-amount-review')).toBeDisabled();
  });

  it('sends the typed amount less the exact fee on Agglayer, with the signed fee of the arrival quote', async () => {
    const posts: string[] = [];
    relayAnswers(async () => MINED, posts);
    const fee = 4_000_000_000_000_000n;
    mockQuoteRelayFee.mockResolvedValue(checkedQuote(fee));
    mockPending = [storedDeductEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();

    // The typed amount less the fee of the quote, not less the reserve: nothing stays at the address.
    const bridged = ETH_DEPOSIT - fee;
    const [deposit] = sentCalls();
    expect(sentCalls()).toHaveLength(1);
    expect(deposit).toMatchObject({ to: L1_BRIDGE, value: bridged });
    expect(decodeFunctionData({ abi: AGGLAYER_BRIDGE_ABI, data: deposit?.data ?? '0x' }).args?.[2]).toBe(bridged);
    // One quote, made when the funds arrive, for the calls of the reviewed amount (the typed amount less the reserve).
    // The send pays the fee of that quote and asks for no second quote.
    expect(mockQuoteRelayFee).toHaveBeenCalledTimes(1);
    const [source, chainId, quoted, feeToken] = mockQuoteRelayFee.mock.calls[0] ?? [];
    expect([source, chainId, feeToken]).toEqual([RELAY_SOURCE, CHAIN_ID, { address: NATIVE, decimals: 18 }]);
    expect(quoted).toEqual([expect.objectContaining({ to: L1_BRIDGE, value: ETH_DEPOSIT - RESERVE })]);
    expect(reviewedFees).toEqual([fee]);
    expect(posts).toEqual(['post']);
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'agglayer', amount: bridged, sourceAmount: '1.496' })
    );
  });

  it('creates no row and sends nothing when the quoted fee is above the reserve of the review', async () => {
    const posts: string[] = [];
    relayAnswers(async () => MINED, posts);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockQuoteRelayFee.mockResolvedValue(checkedQuote(RESERVE + 1n));
    mockPending = [storedDeductEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();

    // The refusal comes before the row: the address step says why, and the pending deposit stays.
    expect(posts).toEqual([]);
    expect(reviewedFees).toEqual([]);
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('depositFlowRelayFeeAboveReserve');
    expect(mockPending.map(entry => entry.id)).toEqual(['stored-1']);
  });

  // A record of a review in `sponsor` mode has no reserve. When the relay deducts a fee at the arrival, every fee would
  // be refused after the row exists: the start refuses before that, and the pending deposit stays.
  it('starts nothing for a deposit that was reviewed with no relay fee, and says that the terms changed', async () => {
    const posts: string[] = [];
    relayAnswers(async () => MINED, posts);
    mockQuoteRelayFee.mockResolvedValue(checkedQuote(4_000_000_000_000_000n));
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();

    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
    expect(reviewedFees).toEqual([]);
    expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('depositFlowTermsChanged');
    expect(mockPending.map(entry => entry.id)).toEqual(['stored-1']);
  });

  const waitForPricingRetries = () =>
    act(async () => {
      await new Promise(resolve => setTimeout(resolve, 150));
    });

  it('tries the pricing again after a read that failed, shows no failure, and then starts', async () => {
    const posts: string[] = [];
    relayAnswers(async () => MINED, posts);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fee = 4_000_000_000_000_000n;
    mockQuoteRelayFee.mockRejectedValueOnce(new Error('the relay did not answer')).mockResolvedValue(checkedQuote(fee));
    mockPending = [storedDeductEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();

    // The first read failed: no failure shows, nothing started, and the pending deposit is still there.
    expect(screen.queryByTestId('deposit-address-failed')).not.toBeInTheDocument();
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    expect(mockPending.map(entry => entry.id)).toEqual(['stored-1']);

    await waitForPricingRetries();
    expect(mockQuoteRelayFee).toHaveBeenCalledTimes(2);
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
    expect(reviewedFees).toEqual([fee]);
    expect(posts).toEqual(['post']);
  });

  // The signed fee of the pricing lives 120 s. Exact fees that are 60 s old when the start is ready are priced again
  // before the claim, so the send does not ask for a new quote (and refuse a higher fee) after the record is gone.
  it('prices a deposit again when its exact fees are too old for the start, at most two times', async () => {
    const posts: string[] = [];
    relayAnswers(async () => MINED, posts);
    const fees = [4_000_000_000_000_000n, 5_000_000_000_000_000n, 6_000_000_000_000_000n];
    for (const fee of fees) mockQuoteRelayFee.mockResolvedValueOnce(checkedQuote(fee));
    mockClockAheadMs = 61_000;
    mockPending = [storedDeductEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();
    await settle();

    // The first pricing and two more; then the start goes on with the last fee.
    expect(mockQuoteRelayFee).toHaveBeenCalledTimes(3);
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
    expect(sentCalls()[0]).toMatchObject({ to: L1_BRIDGE, value: ETH_DEPOSIT - 6_000_000_000_000_000n });
    expect(reviewedFees).toEqual([6_000_000_000_000_000n]);
    expect(posts).toEqual(['post']);
  });

  it('shows the failure after the pricing failed three times, and starts nothing', async () => {
    relayAnswers(async () => MINED);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockQuoteRelayFee.mockRejectedValue(new Error('the relay did not answer'));
    mockPending = [storedDeductEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await waitForPricingRetries();

    expect(mockQuoteRelayFee).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('the relay did not answer');
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    expect(mockPending.map(entry => entry.id)).toEqual(['stored-1']);
  });

  it('asks the pricing once when the relay asks for a wait that its retry policy refuses', async () => {
    relayAnswers(async () => MINED);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    // A `retryAfter` above five minutes ends the retry series of the relay: no one-second retry takes its place.
    mockQuoteRelayFee.mockRejectedValue(new RelayApiError('rate_limited', 429, 'too many requests', 600));
    mockPending = [storedDeductEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await waitForPricingRetries();

    expect(mockQuoteRelayFee).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('too many requests');
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    expect(mockPending.map(entry => entry.id)).toEqual(['stored-1']);
  });

  it('says why when the relay takes no fee in the token', async () => {
    relayAnswers(async () => MINED);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockQuoteRelayFee.mockRejectedValue(new RelayApiError('fee_token_not_accepted', 400, 'not this token'));
    mockPending = [storedDeductEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();

    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('depositFlowRelayFeeTokenNotAccepted');
  });

  it('puts the Agglayer approval in the quote and in the batch by the same rule: an allowance below the typed amount', async () => {
    const fee = 10n ** 15n;
    mockReservePerRelay = 2n * 10n ** 15n;
    mockQuoteRelayFee.mockResolvedValue(checkedQuote(fee, USDC));
    // Between the final amount (the typed amount less the fee) and the typed amount: the two must agree on the approval.
    jest.mocked(readEvmErc20Allowance).mockResolvedValue(USDC_DEPOSIT - 1n);
    await renderRelay();
    await pickUsdc();
    fireEvent.click(screen.getByTestId('deposit-route-change'));
    fireEvent.click(screen.getByTestId('deposit-route-agglayer'));
    await settle();
    await typeAmount('1.505');
    await toAddress();
    await setRelayBalance(USDC_DEPOSIT);
    await settle();

    const quoted: BatchCall[] = mockQuoteRelayFee.mock.calls[0]?.[2] ?? [];
    expect(quoted.map(call => call.to)).toEqual([USDC, L1_BRIDGE]);
    const [approve, deposit] = sentCalls();
    expect(sentCalls().map(call => call.to)).toEqual([USDC, L1_BRIDGE]);
    expect(decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: approve?.data ?? '0x' }).args).toEqual([
      L1_BRIDGE,
      USDC_DEPOSIT - fee
    ]);
    expect(decodeFunctionData({ abi: AGGLAYER_BRIDGE_ABI, data: deposit?.data ?? '0x' }).args?.[2]).toBe(
      USDC_DEPOSIT - fee
    );
    expect(reviewedFees).toEqual([fee]);
  });

  describe('on Epoch', () => {
    const RELAY_RESERVE = 10n ** 15n;
    /** The fee of the ONE batch of the deposit: the approval and the deposit. */
    const DEPOSIT_FEE = 4n * 10n ** 14n;
    /** The Compact address that the wallet knows for the chain: the constant of the Epoch SDK. */
    const KNOWN_COMPACT = getAddress(COMPACT_ADDRESS[CHAIN_ID] ?? COMPACT);
    const lockWith = (compact: `0x${string}`) =>
      jest.mocked(readCompactLockConfig).mockResolvedValue({
        chainId: CHAIN_ID,
        compact,
        allocator: '0x0000000000000000000000000000000000000003',
        resetPeriod: 2,
        scope: 0
      });
    const reviewEpoch = async () => {
      mockReservePerRelay = RELAY_RESERVE;
      await renderRelay();
      await pickUsdc();
      await typeAmount('1.505');
      await toAddress();
    };
    const arrive = async () => {
      await setRelayBalance(USDC_DEPOSIT);
      await settle();
    };

    beforeEach(() => {
      lockWith(KNOWN_COMPACT);
      mockQuoteRelayFee.mockResolvedValue(checkedQuote(DEPOSIT_FEE, USDC));
    });
    afterEach(() => {
      lockWith(COMPACT);
      mockQuoteRelayFee.mockReset();
    });

    it('keeps a reserve for ONE relay at the review: the approval and the deposit go as one batch', async () => {
      await renderRelay();
      mockReservePerRelay = RELAY_RESERVE;
      await pickUsdc();
      await typeAmount('1.505');

      // The reserve comes off first: one forward quote of 1.505 less one reserve of 0.001, a deposit of 1.504.
      expect(mockEpochState.quoteEVMToMidenSend.mock.calls.map(([params]) => params.tokenInAmount)).toEqual([
        (USDC_DEPOSIT - RELAY_RESERVE).toString()
      ]);
      // Two rows: the Epoch fee (0.0015), and the reserve of the one relay (0.001). 1.505 less both is the 1.5025 that
      // arrives.
      expect(screen.getByTestId('deposit-receipt-fee')).toHaveTextContent('0.0015 USDC');
      expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('0.001 USDC');
      await toAddress();
      expect(mockPending[0]).toEqual(
        expect.objectContaining({ route: 'epoch', feeReserveBaseUnits: RELAY_RESERVE.toString(), amount: '1.505' })
      );
    });

    it('prices an Epoch deposit only once the lock settings of the allocator are read', async () => {
      await reviewEpoch();
      const depositId = mockPending[0]?.id;
      cleanup();
      // The deposit opens again while the lock settings are read.
      let answer: (lock: Awaited<ReturnType<typeof readCompactLockConfig>>) => void = () => undefined;
      jest.mocked(readCompactLockConfig).mockReturnValue(
        new Promise(resolve => {
          answer = resolve;
        })
      );
      await renderRelay(depositId);
      await arrive();

      // No pricing with no settings: it would keep the whole reserve of the review as its answer.
      expect(mockQuoteRelayFee).not.toHaveBeenCalled();
      expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
      expect(screen.queryByTestId('deposit-address-failed')).not.toBeInTheDocument();

      await act(async () => {
        answer({
          chainId: CHAIN_ID,
          compact: KNOWN_COMPACT,
          allocator: '0x0000000000000000000000000000000000000003',
          resetPeriod: 2,
          scope: 0
        });
      });
      await settle();
      expect(mockQuoteRelayFee).toHaveBeenCalledTimes(1);
    });

    it('prices a restored deduct Epoch deposit when fastAvailability starts loading before arriving', async () => {
      await reviewEpoch();
      const depositId = mockPending[0]?.id;
      cleanup();

      let answer: (lock: Awaited<ReturnType<typeof readCompactLockConfig>>) => void = () => undefined;
      jest.mocked(readCompactLockConfig).mockReturnValueOnce(
        new Promise(resolve => {
          answer = resolve;
        })
      );
      mockFastAvailability = { state: 'loading' };
      await renderRelay(depositId);
      await arrive();

      expect(mockQuoteRelayFee).not.toHaveBeenCalled();
      expect(screen.queryByTestId('deposit-address-failed')).not.toBeInTheDocument();

      await act(async () => {
        mockFastAvailability = { state: 'available' };
        answer({
          chainId: CHAIN_ID,
          compact: KNOWN_COMPACT,
          allocator: '0x0000000000000000000000000000000000000003',
          resetPeriod: 2,
          scope: 0
        });
        mockBump();
      });
      await settle();
      expect(mockQuoteRelayFee).toHaveBeenCalledTimes(1);
    });

    it('waits until bridgeConfig has a non-null config before pricing restored deduct Epoch and Agglayer deposits', async () => {
      await reviewEpoch();
      const epochDepositId = mockPending[0]?.id;
      cleanup();

      mockSnapshot = { status: 'ready', config: null, lastFetch: null };
      await renderRelay(epochDepositId);
      await arrive();
      expect(mockQuoteRelayFee).not.toHaveBeenCalled();

      await act(async () => {
        mockSnapshot = SNAPSHOT;
        mockBump();
      });
      await settle();
      expect(mockQuoteRelayFee).toHaveBeenCalledTimes(1);

      cleanup();
      mockPending = [storedDeductEthDeposit()];
      mockQuoteRelayFee.mockClear();
      mockQuoteRelayFee.mockResolvedValue(checkedQuote(DEPOSIT_FEE));
      mockSnapshot = { status: 'loading', config: null, lastFetch: null };
      await renderRelay('stored-1');
      await setRelayBalance(ETH_DEPOSIT);
      await settle();
      expect(mockQuoteRelayFee).not.toHaveBeenCalled();

      await act(async () => {
        mockSnapshot = SNAPSHOT;
        mockBump();
      });
      await settle();
      expect(mockQuoteRelayFee).toHaveBeenCalledTimes(1);
    });

    it('asks ONE quote for the approval and the deposit as one batch, and deposits the typed amount less that fee', async () => {
      await reviewEpoch();
      await arrive();

      // The wallet itself relays nothing before the deposit: the Epoch SDK sends the one batch.
      expect(mockRelaySendCalls).not.toHaveBeenCalled();
      // One quote, for the two calls of the batch, with the reviewed amount (the typed amount less the reserve).
      expect(mockQuoteRelayFee).toHaveBeenCalledTimes(1);
      const quoted: BatchCall[] = mockQuoteRelayFee.mock.calls[0]?.[2] ?? [];
      expect(quoted.map(call => call.to.toLowerCase())).toEqual([USDC, KNOWN_COMPACT.toLowerCase()]);
      expect(decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: quoted[0]?.data ?? '0x' }).args).toEqual([
        KNOWN_COMPACT,
        USDC_DEPOSIT - RELAY_RESERVE
      ]);

      // The arrival quote is for 1.505 less the exact fee (0.0004): 1.5046 deposited, 1.5031 out after the Epoch fee.
      expect(mockEpochState.quoteEVMToMidenSend).toHaveBeenLastCalledWith(
        expect.objectContaining({ evmSourceAddress: RELAY, tokenInAmount: (USDC_DEPOSIT - DEPOSIT_FEE).toString() }),
        RELAY
      );
      expect(mockEpochState.quote?.params.minTokenOut).toBe('1503100');
      expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'epoch', sourceAmount: '1.5046', amount: 1_503_100n })
      );
      await waitFor(() =>
        expect(mockEpochState.executeEVMToMiden).toHaveBeenCalledWith('bridge-tx', {
          relayFeeFor: expect.any(Function)
        })
      );
      // The batch of the SDK pays the prepared fee, with no second quote. A second send gets no fee.
      const relayFeeFor: RelaySendFee = mockEpochState.executeEVMToMiden.mock.calls[0]?.[1]?.relayFeeFor;
      expect((await relayFeeFor(quoted)).amount).toBe(DEPOSIT_FEE);
      await expect(relayFeeFor(quoted)).rejects.toMatchObject({ refusal: 'above-reserve' });
      expect(mockQuoteRelayFee).toHaveBeenCalledTimes(1);
    });

    it('quotes the deposit call alone when the allowance covers the typed amount', async () => {
      jest.mocked(readEvmErc20Allowance).mockResolvedValue(USDC_DEPOSIT);
      await reviewEpoch();
      await arrive();

      expect(mockRelaySendCalls).not.toHaveBeenCalled();
      expect(mockQuoteRelayFee).toHaveBeenCalledTimes(1);
      const quoted: BatchCall[] = mockQuoteRelayFee.mock.calls[0]?.[2] ?? [];
      expect(quoted.map(call => call.to.toLowerCase())).toEqual([KNOWN_COMPACT.toLowerCase()]);
      // 1.505 less the one fee of 0.0004: 1.5046 sent, 1.5031 out.
      expect(initiateBridgedReceiveTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'epoch', sourceAmount: '1.5046', amount: 1_503_100n })
      );
    });

    it('sends nothing and creates no row when the arrival quote is past the tolerance', async () => {
      await reviewEpoch();
      quoteWith(EPOCH_FEE + 10_000_000_000_000_000n);
      await arrive();

      // The relay fee quote is only a read: no fee is paid before the Epoch terms are checked.
      expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('depositFlowTermsChanged');
      expect(mockRelaySendCalls).not.toHaveBeenCalled();
      expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
      expect(mockEpochState.executeEVMToMiden).not.toHaveBeenCalled();
    });

    it('holds the terms of the larger deposit to a reviewed amount that grows with it', async () => {
      await reviewEpoch();
      // The review bridged 1.504 and showed 1.5025. The deposit bridges 1.5046, so its floor is 1.503099 less 0.5 %:
      // 1.495583. With an Epoch fee of 0.0093 the deposit gives 1.4953. That is above the floor of the reviewed amount
      // alone (1.5025 less 0.5 %: 1.494988), and below the floor of the larger deposit.
      quoteWith(EPOCH_FEE + 7_800_000_000_000_000n);
      await arrive();

      expect(mockEpochState.quoteEVMToMidenSend).toHaveBeenLastCalledWith(
        expect.objectContaining({ tokenInAmount: (USDC_DEPOSIT - DEPOSIT_FEE).toString() }),
        RELAY
      );
      expect(mockEpochState.quote?.params.minTokenOut).toBe('1495300');
      expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('depositFlowTermsChanged');
      expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
      expect(mockEpochState.executeEVMToMiden).not.toHaveBeenCalled();
    });

    it('refuses the deposit when the Compact address of the allocator is not the known one', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      lockWith(COMPACT);
      await reviewEpoch();
      await arrive();

      expect(screen.getByTestId('deposit-address-failed')).toHaveTextContent('Compact address');
      expect(mockQuoteRelayFee).not.toHaveBeenCalled();
      expect(mockRelaySendCalls).not.toHaveBeenCalled();
      expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();
    });
  });

  describe('with the relay estimate', () => {
    beforeEach(() => {
      mockRealReserve = true;
      // ETH at 5 USD: the fee limit of 0.05 USD is 0.01 ETH, the `RESERVE` of the suite.
      mockPriceMicroUsd = 5_000_000n;
    });

    it('shows the Agglayer fee from the estimate times two, below the fee limit', async () => {
      mockEstimateRelayFee.mockResolvedValue({ fee: 2_000_000_000_000_000n });
      await renderRelay();
      await typeAmount('1.5');

      expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('0.004 ETH');
      // The total is at the estimate, and the minimum is at twice the estimate.
      expect(screen.getByTestId('deposit-receipt-total-amount')).toHaveTextContent('≈ 1.498 ETH');
      expect(screen.getByTestId('deposit-receipt-received-minimum')).toHaveTextContent('1.496 ETH');
      // One estimate of the native deposit, built with one base unit, from the relay address.
      expect(mockEstimateRelayFee).toHaveBeenCalledTimes(1);
      const [from, chainId, calls, feeToken] = mockEstimateRelayFee.mock.calls[0] ?? [];
      expect([from, chainId, feeToken]).toEqual([RELAY, CHAIN_ID, { address: NATIVE, decimals: 18 }]);
      expect(calls).toEqual([expect.objectContaining({ to: L1_BRIDGE, value: 1n })]);
      await typeAmount('1.6');
      expect(mockEstimateRelayFee).toHaveBeenCalledTimes(1);
      await toAddress();
      expect(mockPending[0]).toEqual(expect.objectContaining({ feeReserveBaseUnits: '4000000000000000' }));
    });

    it.each<[string, bigint]>([
      ['equals the limit', 10_000_000_000_000_000n],
      ['exceeds the limit', 15_000_000_000_000_000n]
    ])('hides the Agglayer estimate row and minimum when the estimate %s', async (_case, estimate) => {
      mockEstimateRelayFee.mockResolvedValue({ fee: estimate });
      await renderRelay();
      await typeAmount('1.5');
      await waitFor(() => expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('0.01 ETH'));
      expect(screen.queryByTestId('deposit-receipt-relay-fee-estimate')).not.toBeInTheDocument();
      expect(screen.getByTestId('deposit-receipt-total-amount')).not.toHaveTextContent('≈');
      expect(screen.queryByTestId('deposit-receipt-received-minimum')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('deposit-amount-review'));
      await settle();

      expect(screen.queryByTestId('deposit-review-relay-fee-estimate')).not.toBeInTheDocument();
      expect(screen.getByTestId('deposit-review-relay-fee')).not.toHaveTextContent('depositFlowRelayFeeLimit');
      expect(screen.getByTestId('deposit-review-received')).not.toHaveTextContent('≈');
      expect(screen.queryByTestId('deposit-review-received-minimum')).not.toBeInTheDocument();
    });

    it('shows the Epoch fee from one estimate of the approval and the Compact deposit, which go as one relay', async () => {
      // 0.0001 USDC for the batch of the two calls: 0.0002 with the margin, for the one relay of the route.
      mockEstimateRelayFee.mockResolvedValue({ fee: 10n ** 14n });
      await renderRelay();
      await pickUsdc();
      await typeAmount('1.505');

      await waitFor(() => expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('0.0002 USDC'));
      const epochEstimate = mockEstimateRelayFee.mock.calls.find(([, , calls]) =>
        calls.some((call: BatchCall) => call.to === COMPACT)
      );
      const [from, chainId, calls, feeToken] = epochEstimate ?? [];
      expect([from, chainId, feeToken]).toEqual([RELAY, CHAIN_ID, { address: USDC, decimals: 18 }]);
      expect(calls).toEqual([
        expect.objectContaining({ to: USDC, value: 0n }),
        expect.objectContaining({ to: COMPACT, value: 0n })
      ]);
      expect(decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: calls[0].data }).args).toEqual([
        getAddress(COMPACT),
        1n
      ]);
      await toAddress();
      expect(mockPending[0]).toEqual(
        expect.objectContaining({ route: 'epoch', feeReserveBaseUnits: (2n * 10n ** 14n).toString() })
      );
    });

    it('shows the fee limit when the estimate fails, with no error on screen', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockEstimateRelayFee.mockRejectedValue(
        new RelayApiError('simulation_failed', 409, 'the relayer holds too little')
      );
      await renderRelay();
      await typeAmount('1.5');

      expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('0.01 ETH');
      expect(screen.getByTestId('deposit-receipt-total-amount')).toHaveTextContent('1.49 ETH');
      expect(screen.queryByTestId('deposit-quote-failed')).not.toBeInTheDocument();
      expect(screen.getByTestId('deposit-amount-review')).toBeEnabled();
    });

    it('asks for no estimate in sponsor mode', async () => {
      mockRelayMode = 'sponsor';
      await renderRelay();
      await typeAmount('1.5');

      expect(mockEstimateRelayFee).not.toHaveBeenCalled();
      expect(screen.getByTestId('deposit-receipt-fee')).toHaveTextContent('none');
    });

    describe('in sponsor mode', () => {
      /** The relay account of the address as the service answers it, with no token. */
      const sponsorAccount = (overrides: Partial<RelayAccount> = {}): RelayAccount => ({
        chainId: CHAIN_ID,
        address: RELAY,
        mode: 'sponsor',
        executor: EXECUTOR,
        feeRecipient: null,
        needsAuthorization: true,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(32)}`,
        sequence: 0n,
        feeTokens: [],
        allowedTargets: null,
        balances: [],
        relayerFunded: true,
        ...overrides
      });

      beforeEach(() => {
        mockRelayMode = 'sponsor';
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      });
      afterEach(() => {
        mockFetchRelayAccount.mockReset();
      });

      it('asks the relay account with no token, and lets Review go on when the relayer can pay', async () => {
        mockFetchRelayAccount.mockResolvedValue(sponsorAccount());
        await renderRelay();
        await typeAmount('1.5');

        await waitFor(() => expect(screen.getByTestId('deposit-amount-review')).toBeEnabled());
        expect(mockFetchRelayAccount).toHaveBeenCalledWith({ chainId: CHAIN_ID, address: RELAY });
        expect(screen.queryByTestId('deposit-quote-failed')).not.toBeInTheDocument();
      });

      it('holds Review while the first check of the relayer is in flight', async () => {
        let answer: (account: RelayAccount) => void = () => undefined;
        mockFetchRelayAccount.mockReturnValue(new Promise<RelayAccount>(resolve => (answer = resolve)));
        await renderRelay();
        await typeAmount('1.5');
        expect(screen.getByTestId('deposit-amount-review')).toBeDisabled();
        expect(screen.queryByTestId('deposit-quote-failed')).not.toBeInTheDocument();

        await act(async () => answer(sponsorAccount()));
        expect(screen.getByTestId('deposit-amount-review')).toBeEnabled();
      });

      it.each<[string, Partial<RelayAccount>, string, string]>([
        ['the relayer cannot pay the gas', { relayerFunded: false }, 'depositFlowRelayerUnfunded', 'relayer_unfunded'],
        ['the service names another executor', { executor: RELAY }, 'depositFlowRelayMismatch', 'config_mismatch']
      ])('says that %s and holds Review, before any address shows', async (_name, overrides, text, reason) => {
        mockFetchRelayAccount.mockResolvedValue(sponsorAccount(overrides));
        await renderRelay();
        await typeAmount('1.5');

        expect(await screen.findByTestId('deposit-quote-failed')).toHaveTextContent(text);
        expect(screen.getByTestId('deposit-amount-review')).toBeDisabled();
        expect(mockPending).toEqual([]);
        expect(mockArrivalReads.every(read => read === null)).toBe(true);
        await waitFor(
          () =>
            expect(mockReportUserVisibleError).toHaveBeenCalledWith('raw_bridge_deposit_failed', 'notice', {
              kind: 'bridge_deposit_notice',
              bridgeDepositNoticeStep: 'amount',
              bridgeDepositNoticeRoute: 'agglayer',
              bridgeDepositNoticeReason: reason
            }),
          { timeout: 2500 }
        );
      });
    });
  });

  describe('empty-input gate, route reset, and address-back preservation', () => {
    beforeEach(() => {
      mockRealReserve = true;
      mockRelayMode = 'deduct';
      mockPriceMicroUsd = 1_000_000n;
      mockEstimateRelayFee.mockResolvedValue({ fee: 100n });
      mockQuoteRelayFee.mockResolvedValue(checkedQuote(4_000_000_000_000_000n));
    });

    it('shows NO_FEE_YET and skips readCompactLockConfig before typing, across empty token switches', async () => {
      await renderRelay();
      expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent(NO_FEE_YET);
      expect(readCompactLockConfig).not.toHaveBeenCalled();

      await pickUsdc();
      expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent(NO_FEE_YET);
      expect(readCompactLockConfig).not.toHaveBeenCalled();

      await typeAmount('1.5');
      await waitFor(() => expect(readCompactLockConfig).toHaveBeenCalledTimes(1));
      // One estimate for the chosen route, and one for Agglayer in the list of routes.
      await waitFor(() => expect(mockEstimateRelayFee).toHaveBeenCalledTimes(2));

      await typeAmount('');
      fireEvent.click(screen.getByTestId('deposit-token-selector'));
      fireEvent.click(screen.getByTestId(`deposit-token-${CHAIN_ID}:ETH`));
      await settle();

      expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent(NO_FEE_YET);
      expect(readCompactLockConfig).toHaveBeenCalledTimes(1);
      expect(mockEstimateRelayFee).toHaveBeenCalledTimes(2);
    });

    it('keeps the estimate across leaveAddressStep without flapping useEpochLockConfig and resets on handleDepositAgain', async () => {
      mockEstimateRelayFee.mockResolvedValueOnce({ fee: 2_000_000_000_000_000n }).mockResolvedValueOnce({
        fee: 1_000_000_000_000_000n
      });
      await renderRelay();
      await typeAmount('1.5');
      await waitFor(() => expect(mockEstimateRelayFee).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('0.004 ETH'));

      await toAddress();
      fireEvent.click(screen.getByTestId('page-back'));
      await settle();
      expect(screen.getByTestId('deposit-review-relay-fee')).toHaveTextContent('0.004 ETH');
      expect(readCompactLockConfig).not.toHaveBeenCalled();
      expect(mockEstimateRelayFee).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByTestId('deposit-review-confirm'));
      await settle();
      await setRelayBalance(ETH_DEPOSIT);
      await setRow('received');

      fireEvent.click(screen.getByText('depositFlowDepositAgain'));
      await settle();
      expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent(NO_FEE_YET);

      await typeAmount('2');
      await waitFor(() => expect(mockEstimateRelayFee).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('0.002 ETH'));
    });

    it('reviews an Agglayer deposit at the estimated relay fee and records the amount at the reserve', async () => {
      // The estimate is 0.002 ETH, and the reserve is twice that.
      mockEstimateRelayFee.mockResolvedValue({ fee: 2_000_000_000_000_000n });
      await renderRelay();
      await typeAmount('1.5');
      await waitFor(() => expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('0.004 ETH'));
      fireEvent.click(screen.getByTestId('deposit-amount-review'));
      await settle();

      expect(screen.getByTestId('deposit-review-received')).toHaveTextContent('≈ 1.498 ETH');
      expect(screen.getByTestId('deposit-review-received-minimum')).toHaveTextContent('1.496 ETH');
      expect(screen.getByTestId('deposit-review-relay-fee-estimate')).toHaveTextContent('0.002 ETH');
      expect(screen.getByTestId('deposit-review-relay-fee')).toHaveTextContent('depositFlowRelayFeeLimit');

      fireEvent.click(screen.getByTestId('deposit-review-confirm'));
      await settle();
      expect(mockPending).toEqual([
        expect.objectContaining({ feeReserveBaseUnits: '4000000000000000', outputAmount: '1.496' })
      ]);
    });

    it('keeps one receive amount on the Epoch review, whose quote is for the amount less the reserve', async () => {
      mockEstimateRelayFee.mockResolvedValue({ fee: 100_000_000_000_000n });
      await renderRelay();
      await pickUsdc();
      await typeAmount('1.505');
      await waitFor(() => expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('0.0002 USDC'));
      fireEvent.click(screen.getByTestId('deposit-amount-review'));
      await settle();

      expect(screen.getByTestId('deposit-review-received')).not.toHaveTextContent('≈');
      expect(screen.queryByTestId('deposit-review-received-minimum')).not.toBeInTheDocument();
      expect(screen.queryByTestId('deposit-review-relay-fee-estimate')).not.toBeInTheDocument();
      expect(screen.getByTestId('deposit-review-relay-fee')).not.toHaveTextContent('depositFlowRelayFeeLimit');
    });

    it('preserves Epoch estimate and does not flap useEpochLockConfig across leaveAddressStep', async () => {
      mockEstimateRelayFee.mockResolvedValue({ fee: 100_000_000_000_000n });
      mockQuoteRelayFee.mockResolvedValue(checkedQuote(400n, USDC));
      await renderRelay();
      await pickUsdc();
      expect(readCompactLockConfig).not.toHaveBeenCalled();

      await typeAmount('1.505');
      await waitFor(() => expect(readCompactLockConfig).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('0.0002 USDC'));

      await toAddress();
      const beforeBack = jest.mocked(readCompactLockConfig).mock.calls.length;
      fireEvent.click(screen.getByTestId('page-back'));
      await settle();

      expect(screen.getByTestId('deposit-review-relay-fee')).toHaveTextContent('0.0002 USDC');
      // Only the remounted Review EpochWithdrawalGate reads lock settings once more; useEpochLockConfig itself did not flap.
      expect(readCompactLockConfig).toHaveBeenCalledTimes(beforeBack + 1);
      // The chosen route and the Agglayer row, once each.
      expect(mockEstimateRelayFee).toHaveBeenCalledTimes(2);
    });
  });

  it('shows the relay fee error and holds Review when the wallet has no price of the token', async () => {
    mockReserveStatus = 'unavailable';
    await renderRelay();
    await typeAmount('1.5');

    expect(screen.getByTestId('deposit-quote-failed')).toHaveTextContent('depositFlowRelayFeeUnavailable');
    expect(screen.getByTestId('deposit-amount-review')).toBeDisabled();
    await waitFor(
      () =>
        expect(mockReportUserVisibleError).toHaveBeenCalledWith('raw_bridge_deposit_failed', 'notice', {
          kind: 'bridge_deposit_reserve_unavailable',
          bridgeDepositNoticeStep: 'amount',
          bridgeDepositNoticeRoute: 'agglayer',
          bridgeDepositNoticeReason: 'reserve_unavailable',
          bridgeDepositReserveCause: 'unknown'
        }),
      { timeout: 2500 }
    );
  });

  it('reports the closed price_missing reserve cause through AddressDepositScreen when the real reserve read has no price', async () => {
    mockRealReserve = true;
    mockPriceMicroUsd = undefined;
    await renderRelay();
    await typeAmount('1.5');

    expect(await screen.findByTestId('deposit-quote-failed')).toHaveTextContent('depositFlowRelayFeeUnavailable');
    expect(screen.getByTestId('deposit-amount-review')).toBeDisabled();
    await waitFor(
      () =>
        expect(mockReportUserVisibleError).toHaveBeenCalledWith('raw_bridge_deposit_failed', 'notice', {
          kind: 'bridge_deposit_reserve_unavailable',
          bridgeDepositNoticeStep: 'amount',
          bridgeDepositNoticeRoute: 'agglayer',
          bridgeDepositNoticeReason: 'reserve_unavailable',
          bridgeDepositReserveCause: 'price_missing'
        }),
      { timeout: 2500 }
    );
  });

  it('waits until bridgeConfig loads before starting a restored sponsor Epoch deposit', async () => {
    mockRelayMode = 'sponsor';
    await renderRelay();
    await pickUsdc();
    await typeAmount('1.505');
    await toAddress();
    const depositId = mockPending[0]?.id;
    cleanup();

    mockSnapshot = { status: 'loading', config: null, lastFetch: null };
    mockFastAvailability = { state: 'loading' };
    await renderRelay(depositId);
    await setRelayBalance(USDC_DEPOSIT);
    await settle();

    expect(screen.queryByTestId('deposit-address-failed')).not.toBeInTheDocument();
    expect(initiateBridgedReceiveTransaction).not.toHaveBeenCalled();

    await act(async () => {
      mockSnapshot = SNAPSHOT;
      mockFastAvailability = { state: 'available' };
      mockBump();
    });
    await settle();

    expect(screen.queryByTestId('deposit-address-failed')).not.toBeInTheDocument();
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
  });
});

describe('EvmBridgeDepositScreen from a relay source: sheets', () => {
  it('lists the relay tokens, with no connect-wallet action', async () => {
    await renderRelay();
    fireEvent.click(screen.getByTestId('deposit-token-selector'));

    expect(screen.getByTestId(`deposit-token-${CHAIN_ID}:ETH`)).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId(`deposit-token-${CHAIN_ID}:EPOCH_USDC`)).toHaveTextContent(
      'depositFlowTokenArrivesAs {"token":"USDC"}'
    );
    expect(screen.queryByText(/CIRCLE/)).not.toBeInTheDocument();
    expect(screen.queryByText('depositFlowConnectWalletInstead')).not.toBeInTheDocument();
  });

  it('lists what every route gives, most first, and prices the ones that are not chosen', async () => {
    await renderRelay();
    await pickUsdc();
    await typeAmount('1.505');
    fireEvent.click(screen.getByTestId('deposit-route-change'));

    const rows = screen.getAllByRole('radio').map(option => option.getAttribute('data-testid'));
    expect(rows).toEqual(['deposit-route-agglayer', 'deposit-route-epoch']);
    expect(screen.getByTestId('deposit-route-agglayer')).toHaveTextContent('1.5');
    expect(screen.getByTestId('deposit-route-epoch')).toHaveAttribute('aria-checked', 'true');
    // The chosen route has its own quote.
    expect(mockPreviewEpoch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('deposit-route-agglayer'));
    await settle();
    fireEvent.click(screen.getByTestId('deposit-route-change'));
    expect(mockPreviewEpoch).toHaveBeenCalledWith(expect.objectContaining({ evmTokenAddress: USDC }));
    expect(screen.getByTestId('deposit-route-epoch')).toHaveTextContent('1.4');
  });

  it('greys out the Epoch route when its solver refuses the amount', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockPreviewEpoch.mockRejectedValue(new Error(NO_QUOTE));
    await renderRelay();
    await pickUsdc();
    fireEvent.click(screen.getByTestId('deposit-route-change'));
    fireEvent.click(screen.getByTestId('deposit-route-agglayer'));
    await typeAmount('1.505');
    fireEvent.click(screen.getByTestId('deposit-route-change'));

    expect(screen.getByTestId('deposit-route-epoch')).toBeDisabled();
    expect(screen.getByTestId('deposit-route-epoch')).toHaveTextContent('depositFlowRouteUnavailable');
    // The chosen route is not held by it.
    expect(screen.getByTestId('deposit-amount-review')).toBeEnabled();
  });
});

describe('EvmBridgeDepositScreen from a relay source: hand-over with NEAR Intents', () => {
  const NEAR_ROW = 'near:sol:sol:SOL:miden:wsol';
  const nearRoute: DepositRouteOption = {
    id: 'near-intents',
    name: 'depositFlowNearRoute',
    arrivesIn: 'depositFlowNearArrives',
    received: { amount: '1.4' },
    selected: false
  };

  it('opens on the chain, token, amount and route that a hand-over carries', async () => {
    render(
      <EvmBridgeDepositScreen
        evmAddress={RELAY}
        relaySource={RELAY_SOURCE}
        relayServedChains={[CHAIN_ID]}
        midenAccount={midenAccount}
        relayGasMode="sponsor"
        onClose={onClose}
        initialForm={{ chainId: CHAIN_ID, token: { kind: 'epoch', key: 'USDC' }, amount: '1.505', route: 'agglayer' }}
      />
    );
    await settle();

    expect(screen.getByTestId('deposit-amount-input')).toHaveValue('1.505');
    expect(screen.getByTestId('deposit-receipt-route')).toHaveTextContent('depositFlowRouteAgglayer');
    expect(screen.getByTestId('deposit-token-selector').getAttribute('aria-label')).not.toContain('"token":"ETH"');
  });

  it('reports the chain, token, amount and step', async () => {
    const onFormChange = jest.fn();
    render(
      <EvmBridgeDepositScreen
        evmAddress={RELAY}
        relaySource={RELAY_SOURCE}
        relayServedChains={[CHAIN_ID]}
        midenAccount={midenAccount}
        relayGasMode="sponsor"
        onClose={onClose}
        onFormChange={onFormChange}
      />
    );
    await settle();
    expect(onFormChange).toHaveBeenLastCalledWith({ chainId: CHAIN_ID, token: 'ETH', amount: '', step: 'amount' });
    await typeAmount('1.5');
    expect(onFormChange).toHaveBeenLastCalledWith({ chainId: CHAIN_ID, token: 'ETH', amount: '1.5', step: 'amount' });
  });

  it('shows the rows another flow gives and hands a row the relay does not serve to it', async () => {
    const onOtherToken = jest.fn();
    render(
      <EvmBridgeDepositScreen
        evmAddress={RELAY}
        relaySource={RELAY_SOURCE}
        relayServedChains={[CHAIN_ID]}
        midenAccount={midenAccount}
        relayGasMode="sponsor"
        onClose={onClose}
        tokenSheet={{
          networks: [
            { id: 'sepolia', name: 'Sepolia' },
            { id: 'solana', name: 'Solana' }
          ],
          tokens: [
            {
              id: `${CHAIN_ID}:ETH`,
              symbol: 'ETH',
              receivedSymbol: 'ETH',
              logoFaucetId: undefined,
              network: { id: 'sepolia', name: 'Sepolia' }
            },
            {
              id: NEAR_ROW,
              symbol: 'SOL',
              receivedSymbol: 'wSOL',
              logoFaucetId: 'wsol',
              network: { id: 'solana', name: 'Solana' }
            }
          ]
        }}
        onOtherToken={onOtherToken}
      />
    );
    await settle();
    fireEvent.click(screen.getByTestId('deposit-token-selector'));
    fireEvent.click(screen.getByTestId('deposit-token-network-solana'));
    fireEvent.click(screen.getByTestId(`deposit-token-${NEAR_ROW}`));

    expect(onOtherToken).toHaveBeenCalledWith(NEAR_ROW);
  });

  it('lists the routes of another flow in the list of routes and hands a pick of one to it', async () => {
    const onOtherRoute = jest.fn();
    render(
      <EvmBridgeDepositScreen
        evmAddress={RELAY}
        relaySource={RELAY_SOURCE}
        relayServedChains={[CHAIN_ID]}
        midenAccount={midenAccount}
        relayGasMode="sponsor"
        onClose={onClose}
        otherRoutes={[nearRoute]}
        onOtherRoute={onOtherRoute}
      />
    );
    await settle();
    await pickUsdc();
    await typeAmount('1.505');
    fireEvent.click(screen.getByTestId('deposit-route-change'));

    expect(screen.getByTestId('deposit-route-near-intents')).toHaveTextContent('depositFlowNearRoute');
    fireEvent.click(screen.getByTestId('deposit-route-near-intents'));
    expect(onOtherRoute).toHaveBeenCalledWith('near-intents', [
      expect.objectContaining({ id: 'agglayer' }),
      expect.objectContaining({ id: 'epoch', selected: true })
    ]);
  });
});

describe('EvmBridgeDepositScreen from a relay source: processing and success', () => {
  const startEthDeposit = async () => {
    mockPending = [storedEthDeposit()];
    await renderRelay('stored-1');
    await setRelayBalance(ETH_DEPOSIT);
    await settle();
  };
  const stepState = (index: number) => screen.getByTestId(`deposit-processing-step-${index}`).dataset.state;

  it.each([
    ['submitting', 1],
    ['delivering', 1],
    ['ready', 2]
  ] satisfies [IBridgedReceivePhase, number][])('shows the steps of a %s row', async (phase, now) => {
    await startEthDeposit();
    await setRow(phase);

    expect(stepState(now)).toBe('now');
    expect(stepState(now - 1)).toBe('done');
    expect(screen.getByTestId('deposit-processing-note')).toHaveTextContent('depositFlowProcessingSlowNote');
  });

  it('shows the success screen and starts again', async () => {
    await startEthDeposit();
    const { assetsMetadata } = useWalletStore.getState();
    const faucetId = 'credited-eth';
    useWalletStore.setState({
      assetsMetadata: { ...assetsMetadata, [faucetId]: { name: 'Ether', symbol: 'ETH', decimals: 6 } }
    });
    try {
      await setRow('received', {}, { faucetId, amount: 1_500_000n });
      expect(screen.getByTestId('deposit-success-received')).toHaveTextContent('1.5 ETH');
    } finally {
      useWalletStore.setState({ assetsMetadata });
    }

    expect(screen.getByTestId('deposit-success')).toHaveTextContent('depositFlowArrivedTitle');
    fireEvent.click(screen.getByTestId('deposit-success-again'));
    await settle();
    expect(screen.getByTestId('deposit-amount-input')).toHaveValue('');
  });

  it('goes Home from Done', async () => {
    await startEthDeposit();
    await setRow('received');
    fireEvent.click(screen.getByTestId('deposit-success-done'));

    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('shows the failure of a failed row', async () => {
    await startEthDeposit();
    await setRow('failed', { error: 'The relay reverted' });

    expect(screen.getByTestId('deposit-processing-failed')).toHaveTextContent('The relay reverted');
  });

  it('starts the deposit again from "Try again" on a failed row: the pending deposit returns under a new id and a new start runs', async () => {
    await startEthDeposit();
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(1);
    await setRow('failed', { error: 'The relay did not send the deposit.' });
    fireEvent.click(screen.getByTestId('deposit-processing-relay-again'));
    await settle();

    // The record went back to storage under a new id, since the failed row holds the old one, and the start took it
    // for a new row with that id.
    expect(savePendingRelayDeposit).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: expect.stringMatching(/^pending-/), address: RELAY })
    );
    const again = jest.mocked(savePendingRelayDeposit).mock.calls.at(-1)?.[0];
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(2);
    expect(jest.mocked(initiateBridgedReceiveTransaction).mock.calls[1]?.[0]).toMatchObject({
      pendingRelayDepositId: again?.id
    });
    expect(mockPending).toEqual([]);
  });

  it('saves one pending deposit when "Try again" is tapped twice before the first write ends', async () => {
    await startEthDeposit();
    await setRow('failed', { error: 'The relay did not send the deposit.' });
    const save = jest.mocked(savePendingRelayDeposit);
    const savedBefore = save.mock.calls.length;
    // The first write stays out until the test lets it go, as a slow storage does.
    let release: () => void = () => undefined;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const write = save.getMockImplementation();
    save.mockImplementationOnce(async deposit => {
      await held;
      await write?.(deposit);
    });
    const again = screen.getByTestId('deposit-processing-relay-again');
    fireEvent.click(again);
    fireEvent.click(again);
    release();
    await settle();

    expect(save.mock.calls.length - savedBefore).toBe(1);
    expect(initiateBridgedReceiveTransaction).toHaveBeenCalledTimes(2);
  });

  it('offers no "Try again" for a failed row whose deposit transaction was sent', async () => {
    await startEthDeposit();
    await setRow('failed', { error: 'The deposit reverted', evmTxHash: `0x${'cd'.repeat(32)}` });

    expect(screen.getByTestId('deposit-processing-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('deposit-processing-relay-again')).not.toBeInTheDocument();
  });

  // The processing step follows the tracked row alone. A row that is still `submitting` with its relay job shows
  // "in progress", even while the Epoch store reads `failed`: only the row's own phase shows a failure.
  it('shows a submitting row with a relay job as in progress while the Epoch store reads failed', async () => {
    await startEthDeposit();
    Object.assign(mockEpochState, { status: 'failed', flow: 'evm-to-miden', error: 'sdk said no' });
    await setRow('submitting', { relayJob: JOB });

    expect(stepState(1)).toBe('now');
    expect(screen.queryByTestId('deposit-processing-failed')).not.toBeInTheDocument();
    expect(screen.queryByText('sdk said no')).not.toBeInTheDocument();
    expect(screen.queryByText(/retry/)).not.toBeInTheDocument();
    expect(mockEpochState.quoteEVMToMiden).not.toHaveBeenCalled();
    expect(mockEpochState.quoteEVMToMidenSend).not.toHaveBeenCalled();
  });
});
