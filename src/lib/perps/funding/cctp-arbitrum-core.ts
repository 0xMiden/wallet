import BigNumber from 'bignumber.js';
import {
  encodeAbiParameters,
  encodeFunctionData,
  formatUnits,
  isAddress,
  padHex,
  parseUnits,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex
} from 'viem';
import { arbitrum, arbitrumSepolia, mainnet, sepolia } from 'viem/chains';

import { field, unsignedDecimal } from 'lib/bridge/providers/xreserve/cctp-schema';
import { postCircleJson } from 'lib/bridge/providers/xreserve/circle-http';
import { batchNonceOf, buildFeeCall, type BatchCall } from 'lib/evm-relay/batch';
import { fetchRelayAccount, fetchRelayJob, fetchRelayQuote, submitRelay } from 'lib/evm-relay/client';
import { RelayApiError } from 'lib/evm-relay/errors';
import type { RelayAuthorization } from 'lib/evm-relay/types';
import type { ITransactionStatus, MarketDepositVenue } from 'lib/miden/db/types';
import { awaitWithAbort, throwIfAborted, withLinkedSignal, withPerpsMutex } from 'lib/perps/lock';
import type { PerpsNonFundingLedgerUpdate } from 'lib/perps/types';
import type { PlatformAuthCredential } from 'lib/platform-auth/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsCctpFundingConfig, RelayChainConfig, RelayConfig } from 'lib/remote-config/schema';
import type { RelaySignRequest } from 'lib/shared/types';
import { initiateUsdcxBurn } from 'lib/usdcx/burn';
import { estimateUsdcxBurnFeeReserve } from 'lib/usdcx/burn-fee';
import { fetchCctpBurnQuote } from 'lib/usdcx/cctp';
import type { UsdcxExecutorSource } from 'lib/usdcx/constant';
import { buildDepositForBurnWithHookAndFeesArgs, buildExecutorBurnIntent, encodeHookFrame } from 'lib/usdcx/executor';
import { ERC20_APPROVE_ABI, TOKEN_MESSENGER_WITH_FEES_ABI } from 'lib/usdcx/protocol';
import { midenAccountHexToXReserveRecipient, midenAccountRefToXReserveRecipient } from 'lib/usdcx/recipient';
import { requireUsdcxFaucetId } from 'lib/usdcx/withdrawal';

import { healMidenFailedDepositRow, isHyperCoreSubstage } from './reconciler-core';

export const HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2_CORE: Address = '0x1baAbB04529D43a73232B713C0FE471f7c7334d5';
export const CIRCLE_ARBITRUM_SEPOLIA_USDC_CORE: Address = '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d';

const ARBITRUM_CIRCLE_DOMAIN = 3;
const CCTP_FORWARD_MAX_FEE_UNITS = 500_000n;
const CCTP_ARRIVAL_FEE_TOLERANCE_BPS = 200n;
export const MIN_CCTP_BURN_UNITS = 1_000_000n;
const SMALL_BURN_QUOTE_THRESHOLD_UNITS = 5_000_000n;
const SUBMITTED_PARTIAL_ARRIVAL_GRACE_MS = 600_000;
const SUBMITTED_UNARRIVED_TTL_MS = 3_600_000;
const ARBITRUM_RELAY_ESTIMATE_FEE_USD = '0.025';
const DEFAULT_RELAY_DEADLINE_SEC = 10 * 60;
export const PERPS_CCTP_RELAY_MUTEX_TIMEOUT_MS = 60_000;
const RELAY_JOB_ID_REGEX = /^0x[0-9a-fA-F]{64}$/;
export const CCTP_CLOSE_ONLY_REFUND_NOTE = 'Returning Arbitrum USDC to Miden (Close-Only mode)';
const PENDING_LEDGER_LOOKBACK_MS = 5_000;
const PENDING_LEDGER_NEGATIVE_FAIL_MS = 120_000;
const PENDING_UNCONFIRMED_TTL_MS = 600_000;

export function isValidRelayJobId(value: string | undefined): value is Hex {
  return typeof value === 'string' && RELAY_JOB_ID_REGEX.test(value);
}

function isRelayNotFoundError(err: unknown): boolean {
  return err instanceof RelayApiError && (err.status === 404 || err.code === 'not_found');
}

export interface QuoteXReserveDepositExitParams {
  amountUnits: bigint;
  faucetId: string;
  midenAccount: string;
  burnerAddress: Address;
  destinationChainId: number;
  destinationUsdc: Address;
  snapshot: BridgeConfigSnapshot;
}

/**
 * Pure-TS Miden-to-Arbitrum xReserve withdrawal quote helper using `midenAccountRefToXReserveRecipient`
 * without requiring SDK WASM initialization on the UI thread.
 */
export async function quoteXReserveDepositExit({
  amountUnits,
  faucetId,
  midenAccount,
  burnerAddress,
  destinationChainId,
  destinationUsdc,
  snapshot
}: QuoteXReserveDepositExitParams): Promise<{ feeUsd: string; receivedUsd: string } | null> {
  const cfg = snapshot.config;
  const usdcxProvider = cfg?.['bridge-providers']?.usdcx;
  const xReserveEntry = Object.values(cfg?.supportedEvmChains ?? {}).find(
    entry => entry.bridges.usdcx?.deposit?.route === 'xreserve'
  );
  const arbEntry = Object.values(cfg?.supportedEvmChains ?? {}).find(entry => entry.chainId === destinationChainId);
  const destinationDomain = arbEntry?.bridges.usdcx?.domain ?? ARBITRUM_CIRCLE_DOMAIN;
  const attestationApi = usdcxProvider?.attestationUrl?.trim();
  const midenDomain = usdcxProvider?.midenDomain;
  if (
    !attestationApi ||
    typeof midenDomain !== 'number' ||
    !xReserveEntry?.bridges.usdcx ||
    !isAddress(burnerAddress)
  ) {
    return null;
  }
  const recipient = padHex(burnerAddress, { size: 32 }).toLowerCase();
  const token = padHex(destinationUsdc, { size: 32 }).toLowerCase();
  const depositor = midenAccountRefToXReserveRecipient(midenAccount).toLowerCase();
  const remoteToken = midenAccountRefToXReserveRecipient(faucetId).toLowerCase();
  const body = await postCircleJson(`${attestationApi.replace(/\/+$/, '')}/v1/prepare-withdrawal`, {
    batches: [
      {
        token: 'USDC',
        remoteDomain: midenDomain,
        remoteDepositor: depositor,
        finalDestinationDomain: destinationDomain,
        finalDestinationRecipient: recipient,
        valueIncludingFees: formatUnits(amountUnits, 6),
        useCircleForwarding: true,
        forwardingOptions: { maxFee: '0.300000', usesFastFinality: true }
      }
    ]
  });
  const batches = field(body, 'batches');
  const intents = Array.isArray(batches) && batches.length === 1 ? field(batches[0], 'burnIntents') : undefined;
  const intent = Array.isArray(intents) && intents.length === 1 ? intents[0] : undefined;
  const spec = field(intent, 'spec');
  const hook = field(spec, 'hookData');
  const fee = field(intent, 'maxFee');
  const payout = field(spec, 'value');
  const matches = (candidate: unknown, expected: string) =>
    typeof candidate === 'string' && candidate.toLowerCase() === expected;
  if (
    field(spec, 'version') !== 1 ||
    field(spec, 'sourceDomain') !== xReserveEntry.bridges.usdcx.domain ||
    field(spec, 'destinationDomain') !== destinationDomain ||
    !matches(field(spec, 'destinationRecipient'), recipient) ||
    !matches(field(spec, 'destinationToken'), token) ||
    field(hook, 'remoteDomain') !== midenDomain ||
    !matches(field(hook, 'remoteDepositor'), depositor) ||
    !matches(field(hook, 'remoteToken'), remoteToken) ||
    !matches(field(hook, 'forwardingContractAddress'), zeroHash) ||
    field(hook, 'forwardingCalldata') !== '0x' ||
    !unsignedDecimal(fee) ||
    !unsignedDecimal(payout) ||
    BigInt(payout) <= 0n ||
    BigInt(payout) + BigInt(fee) !== amountUnits
  ) {
    throw new Error('Circle withdrawal quote terms changed');
  }
  return {
    feeUsd: formatUnits(BigInt(fee), 6),
    receivedUsd: formatUnits(BigInt(payout), 6)
  };
}

export interface CctpTransferRowBase {
  id: string;
  accountId: string;
  burnerIndex: number;
  burnerAddress: string;
  direction: 'deposit' | 'withdraw';
  rail: string;
  status: string;
  amountUsd: string;
  feeUsd?: string;
  expectedNetUsd?: string;
  externalId?: string;
  txHash?: string;
  midenTxId?: string;
  errorMessage?: string;
  restoredFromBackup?: boolean;
  substage?: string;
  sweepPendingSince?: number;
  createdAt: number;
  updatedAt: number;
}

export interface CctpPollResultBase {
  status: string;
  txHash?: string;
  externalId?: string;
  errorMessage?: string;
  substage?: string;
  sweepPendingSince?: number;
  clearSubstage?: boolean;
}

export interface CctpSharedNetworkDeps {
  estimateBurnFee?: typeof estimateUsdcxBurnFeeReserve;
  initiateBurn?: typeof initiateUsdcxBurn;
  getUsdcxFaucetId?: typeof requireUsdcxFaucetId;
  quoteXReserveExit?: (
    params: QuoteXReserveDepositExitParams
  ) => Promise<{ feeUsd: string; receivedUsd: string } | null>;
  fetchCctpQuote?: (params: {
    sourceDomain: number;
    destinationDomain: number;
    baseUrl: string;
    amount: bigint;
    feeToken: Address;
    destinationCaller: Hex;
    hookData: Hex;
  }) => Promise<Awaited<ReturnType<typeof fetchCctpBurnQuote>>>;
  fetchRelayAccount?: (
    chain: RelayChainConfig,
    address: Address,
    tokens: Address[],
    relayConfig: RelayConfig,
    signal?: AbortSignal
  ) => Promise<Awaited<ReturnType<typeof fetchRelayAccount>>>;
  fetchRelayQuote?: (
    chain: RelayChainConfig,
    address: Address,
    feeToken: Address,
    calls: BatchCall[],
    relayConfig: RelayConfig,
    signal?: AbortSignal
  ) => Promise<Awaited<ReturnType<typeof fetchRelayQuote>>>;
  submitRelayFn?: (
    submission: Parameters<typeof submitRelay>[0],
    relayConfig: RelayConfig,
    signal?: AbortSignal
  ) => Promise<Awaited<ReturnType<typeof submitRelay>>>;
  fetchRelayJobFn?: (
    query: Parameters<typeof fetchRelayJob>[0],
    relayConfig: RelayConfig,
    signal?: AbortSignal
  ) => Promise<Awaited<ReturnType<typeof fetchRelayJob>>>;
  wakeTransactionProcessor?: () => void | Promise<void>;
  getRemoteRecipientHex?: (accountPublicKey: string) => Hex;
  getNow?: () => number;
}

export interface ValidatedCctpConfig {
  isTestnet: boolean;
  cctp: {
    chainId: number;
    usdc: Address;
    tokenMessengerWithFees: Address;
    cctpForwarder: Address;
    bridge2: Address;
    hyperEvmDomain: number;
  };
  relay: RelayConfig;
  relayChain: RelayChainConfig;
}

export function normalizeValidatedCctpConfig(opts: {
  label: 'Perps' | 'Predictions';
  isTestnet?: boolean;
  cctp?: PerpsCctpFundingConfig;
  relay?: RelayConfig;
}): ValidatedCctpConfig {
  const { label, isTestnet = false, cctp, relay } = opts;
  if (!cctp || !relay) {
    throw new Error(`${label} Arbitrum CCTP funding is unavailable`);
  }
  if (cctp.usdc.toLowerCase() === zeroAddress) {
    throw new Error(`${label} Arbitrum CCTP USDC address is unconfigured`);
  }
  if (isTestnet && cctp.chainId === 421614) {
    if (cctp.usdc.toLowerCase() === CIRCLE_ARBITRUM_SEPOLIA_USDC_CORE.toLowerCase()) {
      throw new Error(
        `Arbitrum Sepolia ${label} CCTP requires Hyperliquid USDC2 (${HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2_CORE}), not Circle testnet USDC`
      );
    }
  }
  const normalizedCctp = {
    ...cctp,
    usdc: cctp.usdc.toLowerCase() as Address,
    tokenMessengerWithFees: cctp.tokenMessengerWithFees.toLowerCase() as Address,
    cctpForwarder: cctp.cctpForwarder.toLowerCase() as Address,
    bridge2: cctp.bridge2.toLowerCase() as Address
  };
  const relayChain: RelayChainConfig = {
    key: 'arbitrum',
    chainId: normalizedCctp.chainId,
    executor: relay.executor.toLowerCase() as Address,
    calibur: { ...relay.calibur, address: relay.calibur.address.toLowerCase() as Address },
    maxFeeMicroUsd: relay.maxFee.l2,
    ...(relay.feeRecipient ? { feeRecipient: relay.feeRecipient.toLowerCase() as Address } : {})
  };
  return { isTestnet, cctp: normalizedCctp, relay, relayChain };
}

function resolveRemoteRecipient(accountPublicKey: string): Hex {
  if (/^0x[0-9a-fA-F]{30}$/.test(accountPublicKey)) {
    return midenAccountHexToXReserveRecipient(accountPublicKey);
  }
  return midenAccountRefToXReserveRecipient(accountPublicKey);
}

export function resolveArbitrumWithdrawExecutorSource(
  snapshot: BridgeConfigSnapshot,
  cctp: ValidatedCctpConfig['cctp']
): UsdcxExecutorSource | null {
  const cfg = snapshot.config;
  if (!cfg || !cfg.supportedEvmChains) return null;
  const irisUrl = cfg['bridge-providers']?.usdcx?.irisUrl;
  const midenDomain = cfg['bridge-providers']?.usdcx?.midenDomain;
  const arb = Object.values(cfg.supportedEvmChains).find(c => c.chainId === cctp.chainId);
  const usdcxOnArb = arb?.bridges?.usdcx;
  if (!irisUrl || typeof midenDomain !== 'number' || usdcxOnArb?.deposit?.route !== 'executor') return null;
  const execChain = cfg.supportedEvmChains[usdcxOnArb.deposit.executorChain];
  const execUsdcx = execChain?.bridges.usdcx;
  const execCfg = execUsdcx?.executor;
  if (!execChain || !execUsdcx || !execCfg) return null;
  return {
    route: 'cctp-executor',
    chain: cctp.chainId === 421614 ? arbitrumSepolia : arbitrum,
    domain: usdcxOnArb.domain ?? ARBITRUM_CIRCLE_DOMAIN,
    irisApi: irisUrl,
    usdc: cctp.usdc,
    tokenMessengerWithFees: cctp.tokenMessengerWithFees,
    target: {
      executor: execCfg.address.toLowerCase() as Address,
      handler: execCfg.handler.toLowerCase() as Address,
      domain: execUsdcx.domain,
      midenDomain,
      chain: execChain.chainId === 11155111 ? sepolia : mainnet,
      attestationApi: cfg['bridge-providers'].usdcx.attestationUrl ?? '',
      irisApi: irisUrl,
      xReserve: (execUsdcx.deposit?.route === 'xreserve'
        ? execUsdcx.deposit.xReserve
        : execCfg.address
      ).toLowerCase() as Address,
      usdc: (execUsdcx.tokens.USDC?.contractAddress ?? cctp.usdc).toLowerCase() as Address
    }
  };
}

export interface CctpWithdrawExecContext<TRow extends CctpTransferRowBase> {
  listNonTerminalWithAbort: (accountId: string, burnerAddress: string, signal?: AbortSignal) => Promise<TRow[]>;
  estimateWithdrawHop2FeeUnits: (
    snapshot: BridgeConfigSnapshot,
    cctp: ValidatedCctpConfig['cctp'],
    relay: ValidatedCctpConfig['relay'],
    relayChain: ValidatedCctpConfig['relayChain'],
    accountPublicKey: string,
    burnerAddr: Address,
    expectedNetUnits: bigint,
    signal?: AbortSignal
  ) => Promise<bigint>;
}

export interface BuildCctpArbitrumCoreOptions<
  TRow extends CctpTransferRowBase,
  TPoll extends CctpPollResultBase
> extends CctpSharedNetworkDeps {
  label: 'Perps' | 'Predictions';
  minDepositUsd: number;
  minWithdrawUsd: number;
  activationFeeUsd: number;
  withdraw3FeeUsd: number;
  relayMutexPrefix: 'perps-relay' | 'predictions-relay';
  depositIdPrefix: 'perps-cctp-dep' | 'predictions-cctp-dep';
  relayMutexTimeoutMs?: number;
  emitClearSubstage?: boolean;
  assertValidConfig: (snapshot: BridgeConfigSnapshot) => ValidatedCctpConfig;
  isDepositAvailable: (snapshot: BridgeConfigSnapshot) => boolean;
  formatDecimal: (val: BigNumber.Value) => string;
  signBurnerOp: (
    accountId: string,
    burnerIndex: number,
    req: RelaySignRequest
  ) => Promise<
    { op: 'authorization'; authorization: RelayAuthorization } | { op: 'batch'; digest?: Hex; signature: Hex }
  >;
  fetchUserNonFundingLedgerUpdates?: (
    user: Address,
    startTime: number,
    endTime?: number,
    signal?: AbortSignal
  ) => Promise<PerpsNonFundingLedgerUpdate[]>;
  transferStore: {
    listNonTerminalByBurner?: (accountId: string, burnerAddress: string) => Promise<TRow[]>;
    getTransactionStatus?: (id: string) => Promise<ITransactionStatus | undefined>;
    add: (row: TRow) => Promise<void>;
    update: (id: string, patch: Partial<TRow>) => Promise<void>;
  };
  markFailedBestEffort: (id: string, err: unknown, updatedAt: number) => Promise<void>;
  executeWithdrawCustom: (
    input: {
      snapshot: BridgeConfigSnapshot;
      accountPublicKey: string;
      burnerIndex: number;
      burnerAddress: Address;
      amountUsd: string;
      slippageBps: number;
      credential?: string;
      platformCredential?: PlatformAuthCredential;
    },
    ctx: CctpWithdrawExecContext<TRow>
  ) => Promise<{ transfer: TRow }>;
  pollCustomSubstage?: (
    row: TRow,
    snapshot: BridgeConfigSnapshot,
    opts?: { closeOnly?: boolean; signal?: AbortSignal }
  ) => Promise<TPoll | null>;
  onRelayJobSucceeded?: (ctx: {
    row: TRow;
    mode: 'deposit' | 'withdraw';
    closeOnlyRefund: boolean;
    pendingStatus?: 'settling' | 'restored';
    jobId: Hex;
    txHash?: Hex;
    now: number;
  }) => TPoll | null;
}

/**
 * Shared Arbitrum CCTP funding adapter engine handling Relay/Circle quoting, Miden USDCx burn initiation,
 * Calibur EIP-7702 relay batch execution, Close-Only refunds, and pending ledger verification.
 */
export function buildCctpArbitrumAdapterCore<TRow extends CctpTransferRowBase, TPoll extends CctpPollResultBase>(
  deps: BuildCctpArbitrumCoreOptions<TRow, TPoll>
) {
  const estimateBurnFee = deps.estimateBurnFee ?? estimateUsdcxBurnFeeReserve;
  const initiateBurn = deps.initiateBurn ?? initiateUsdcxBurn;
  const getUsdcxFaucetId = deps.getUsdcxFaucetId ?? requireUsdcxFaucetId;
  const getRemoteRecipient = deps.getRemoteRecipientHex ?? resolveRemoteRecipient;
  const getNow = deps.getNow ?? (() => Date.now());

  const fetchCctp = (params: {
    sourceDomain: number;
    destinationDomain: number;
    baseUrl: string;
    amount: bigint;
    feeToken: Address;
    destinationCaller: Hex;
    hookData: Hex;
  }) =>
    deps.fetchCctpQuote
      ? deps.fetchCctpQuote(params)
      : fetchCctpBurnQuote(params.sourceDomain, params.destinationDomain, {
          baseUrl: params.baseUrl,
          amount: params.amount,
          feeToken: params.feeToken,
          destinationCaller: params.destinationCaller,
          hookData: params.hookData,
          fast: true
        });

  const readRelayAccount = (
    chain: RelayChainConfig,
    address: Address,
    tokens: Address[],
    relay: RelayConfig,
    signal?: AbortSignal
  ) => {
    throwIfAborted(signal);
    return deps.fetchRelayAccount
      ? deps.fetchRelayAccount(chain, address, tokens, relay, signal)
      : fetchRelayAccount({ chainId: chain.chainId, address, tokens }, { baseUrl: relay.baseUrl, signal });
  };

  const readRelayQuote = (
    chain: RelayChainConfig,
    address: Address,
    feeToken: Address,
    calls: BatchCall[],
    relay: RelayConfig,
    signal?: AbortSignal
  ) => {
    throwIfAborted(signal);
    return deps.fetchRelayQuote
      ? deps.fetchRelayQuote(chain, address, feeToken, calls, relay, signal)
      : fetchRelayQuote(
          { chainId: chain.chainId, evmAddress: address, feeToken, calls },
          { baseUrl: relay.baseUrl, signal }
        );
  };

  const postRelay = (submission: Parameters<typeof submitRelay>[0], relay: RelayConfig, signal?: AbortSignal) => {
    throwIfAborted(signal);
    return deps.submitRelayFn
      ? deps.submitRelayFn(submission, relay, signal)
      : submitRelay(submission, { baseUrl: relay.baseUrl, signal });
  };

  const signBurnerOp = (accountId: string, burnerIndex: number, req: RelaySignRequest, signal?: AbortSignal) => {
    throwIfAborted(signal);
    const signPromise = deps.signBurnerOp(accountId, burnerIndex, req);
    return signal ? awaitWithAbort(signPromise, signal) : signPromise;
  };

  const quoteCctpBurn = (params: Parameters<typeof fetchCctp>[0], signal?: AbortSignal) => {
    throwIfAborted(signal);
    const quotePromise = fetchCctp(params);
    return signal ? awaitWithAbort(quotePromise, signal) : quotePromise;
  };

  const listNonTerminalWithAbort = async (
    accountId: string,
    burnerAddress: string,
    signal?: AbortSignal
  ): Promise<TRow[]> => {
    throwIfAborted(signal);
    const rows = await awaitWithAbort(
      Promise.resolve(deps.transferStore.listNonTerminalByBurner?.(accountId, burnerAddress) ?? []),
      signal
    );
    throwIfAborted(signal);
    const remaining: TRow[] = [];
    for (const row of rows) {
      const healed = await awaitWithAbort(
        healMidenFailedDepositRow({
          row,
          getTransactionStatus: deps.transferStore.getTransactionStatus,
          update: deps.transferStore.update,
          now: getNow(),
          clearSubstage: true,
          signal
        }),
        signal
      );
      if (!healed) {
        remaining.push(row);
      }
    }
    return remaining;
  };

  const readRelayJob = (query: Parameters<typeof fetchRelayJob>[0], relay: RelayConfig, signal?: AbortSignal) => {
    throwIfAborted(signal);
    return deps.fetchRelayJobFn
      ? deps.fetchRelayJobFn(query, relay, signal)
      : fetchRelayJob(query, { baseUrl: relay.baseUrl, signal });
  };

  const withClearSubstage = (result: CctpPollResultBase): TPoll =>
    (deps.emitClearSubstage &&
    (result.status === 'completed' || result.status === 'failed' || result.status === 'refunded')
      ? { ...result, clearSubstage: true }
      : result) as TPoll;

  async function buildWithdrawHop2Calls(
    snapshot: BridgeConfigSnapshot,
    cctp: ValidatedCctpConfig['cctp'],
    accountPublicKey: string,
    burnerAddr: Address,
    burnAmount: bigint,
    signal?: AbortSignal
  ): Promise<{ approveCall: BatchCall; burnCall: BatchCall; feeTotalAmount: bigint }> {
    throwIfAborted(signal);
    const source = resolveArbitrumWithdrawExecutorSource(snapshot, cctp);
    if (!source) throw new Error('Missing Arbitrum xReserve executor config for withdrawal');
    const remoteRecipient = getRemoteRecipient(accountPublicKey);
    const intent = buildExecutorBurnIntent(formatUnits(burnAmount, 6), source, remoteRecipient, burnerAddr);
    const quote = await quoteCctpBurn(
      {
        sourceDomain: source.domain,
        destinationDomain: source.target.domain,
        baseUrl: source.irisApi,
        amount: intent.value,
        feeToken: cctp.usdc,
        destinationCaller: intent.destinationCaller,
        hookData: intent.hookData
      },
      signal
    );
    const args = buildDepositForBurnWithHookAndFeesArgs(
      source,
      intent,
      { signedQuote: quote.signedQuote, feeTotalAmount: quote.feeTotalAmount },
      burnerAddr
    );
    const approveData = encodeFunctionData({
      abi: ERC20_APPROVE_ABI,
      functionName: 'approve',
      args: [cctp.tokenMessengerWithFees, intent.value + quote.feeTotalAmount]
    });
    const burnData = encodeFunctionData({
      abi: TOKEN_MESSENGER_WITH_FEES_ABI,
      functionName: 'depositForBurnWithHookAndFees',
      args
    });
    return {
      approveCall: { to: cctp.usdc.toLowerCase() as Address, value: 0n, data: approveData },
      burnCall: { to: cctp.tokenMessengerWithFees.toLowerCase() as Address, value: 0n, data: burnData },
      feeTotalAmount: quote.feeTotalAmount
    };
  }

  async function estimateWithdrawHop2FeeUnits(
    snapshot: BridgeConfigSnapshot,
    cctp: ValidatedCctpConfig['cctp'],
    relay: ValidatedCctpConfig['relay'],
    relayChain: ValidatedCctpConfig['relayChain'],
    accountPublicKey: string,
    burnerAddr: Address,
    expectedNetUnits: bigint,
    signal?: AbortSignal
  ): Promise<bigint> {
    throwIfAborted(signal);
    if (!resolveArbitrumWithdrawExecutorSource(snapshot, cctp)) {
      throw new Error('Missing Arbitrum xReserve executor config for withdrawal');
    }
    getRemoteRecipient(accountPublicKey);
    const fallbackFeeUnits = parseUnits(ARBITRUM_RELAY_ESTIMATE_FEE_USD, 6);
    let circleFeeUnits: bigint | undefined;
    try {
      const calls = await buildWithdrawHop2Calls(
        snapshot,
        cctp,
        accountPublicKey,
        burnerAddr,
        expectedNetUnits,
        signal
      );
      circleFeeUnits = calls.feeTotalAmount;
      const account = await readRelayAccount(relayChain, burnerAddr, [cctp.usdc], relay, signal);
      let relayFee = 0n;
      if (account.mode === 'deduct') {
        const relayQuote = await readRelayQuote(
          relayChain,
          burnerAddr,
          cctp.usdc,
          [calls.approveCall, calls.burnCall],
          relay,
          signal
        );
        relayFee = relayQuote.fee;
      }
      return calls.feeTotalAmount + relayFee;
    } catch (err) {
      throwIfAborted(signal);
      if (expectedNetUnits < SMALL_BURN_QUOTE_THRESHOLD_UNITS) {
        throw err;
      }
      return (circleFeeUnits ?? 0n) + fallbackFeeUnits;
    }
  }

  async function resolveDepositBridgeFeeUsd(
    input: { accountPublicKey: string; burnerAddress: Address; snapshot: BridgeConfigSnapshot },
    cctp: ValidatedCctpConfig['cctp'],
    amountUnits: bigint
  ): Promise<BigNumber> {
    const quoteXReserve = deps.quoteXReserveExit ?? quoteXReserveDepositExit;
    try {
      const quoted = await quoteXReserve({
        amountUnits,
        faucetId: getUsdcxFaucetId(),
        midenAccount: input.accountPublicKey,
        burnerAddress: input.burnerAddress,
        destinationChainId: cctp.chainId,
        destinationUsdc: cctp.usdc,
        snapshot: input.snapshot
      });
      return quoted ? new BigNumber(quoted.feeUsd) : new BigNumber(0);
    } catch (err) {
      if (amountUnits < SMALL_BURN_QUOTE_THRESHOLD_UNITS) {
        throw err;
      }
      return new BigNumber(0);
    }
  }

  async function pollRelayJobReadOnly(
    externalId: Hex,
    row: TRow,
    snapshot: BridgeConfigSnapshot,
    pendingStatus: 'settling' | 'restored',
    signal?: AbortSignal,
    successStatus: 'completed' | 'refunded' = 'completed',
    includeRefundNote = false
  ): Promise<TPoll> {
    const { cctp, relay } = deps.assertValidConfig(snapshot);
    const job = await readRelayJob({ id: externalId, chainId: cctp.chainId }, relay, signal);
    throwIfAborted(signal);
    if (job.state === 'pending') {
      return {
        status: pendingStatus,
        externalId: job.id,
        txHash: job.txHash,
        ...(includeRefundNote ? { errorMessage: CCTP_CLOSE_ONLY_REFUND_NOTE } : {})
      } as TPoll;
    }
    if (job.state !== 'succeeded') {
      return withClearSubstage({
        status: 'failed',
        externalId: job.id,
        txHash: job.txHash
      });
    }
    if (
      successStatus === 'refunded' ||
      (row.direction === 'deposit' && row.errorMessage === CCTP_CLOSE_ONLY_REFUND_NOTE)
    ) {
      return withClearSubstage({
        status: 'refunded',
        externalId: job.id,
        txHash: job.txHash
      });
    }
    if (pendingStatus !== 'restored') {
      const custom = deps.onRelayJobSucceeded?.({
        row,
        mode: row.direction,
        closeOnlyRefund: false,
        pendingStatus,
        jobId: job.id,
        txHash: job.txHash,
        now: getNow()
      });
      if (custom) return custom;
    }
    return withClearSubstage({
      status: 'completed',
      externalId: job.id,
      txHash: job.txHash
    });
  }

  async function relayArbitrumBatchUnlocked(
    row: TRow,
    snapshot: BridgeConfigSnapshot,
    mode: 'deposit' | 'withdraw',
    closeOnlyRefund: boolean,
    signal: AbortSignal
  ): Promise<TPoll> {
    const { cctp, relay, relayChain } = deps.assertValidConfig(snapshot);
    if (closeOnlyRefund && !resolveArbitrumWithdrawExecutorSource(snapshot, cctp)) {
      return withClearSubstage({
        status: 'failed',
        errorMessage: 'Missing Arbitrum xReserve executor config for withdrawal'
      });
    }
    const burnerAddr = row.burnerAddress.toLowerCase() as Address;
    const siblings = await listNonTerminalWithAbort(row.accountId, burnerAddr, signal);
    const blockingSibling = siblings.find(
      other =>
        other.id !== row.id &&
        (other.status === 'settling' ||
          other.direction !== row.direction ||
          other.createdAt < row.createdAt ||
          (other.createdAt === row.createdAt && other.id < row.id))
    );
    if (blockingSibling) {
      return { status: row.status } as TPoll;
    }

    const account = await readRelayAccount(relayChain, burnerAddr, [cctp.usdc], relay, signal);
    const balance = account.balances[0]?.balance ?? 0n;
    const isWithdrawRow = row.direction === 'withdraw';
    const requestedUnits = isWithdrawRow
      ? parseUnits(
          deps.formatDecimal(
            (row.expectedNetUsd !== undefined
              ? BigNumber.max(0, new BigNumber(row.expectedNetUsd))
              : BigNumber.max(0, new BigNumber(row.amountUsd).minus(deps.withdraw3FeeUsd))
            ).decimalPlaces(6, BigNumber.ROUND_DOWN)
          ),
          6
        )
      : parseUnits(row.amountUsd, 6);
    const quotedBridgeFeeUsd = isWithdrawRow
      ? new BigNumber(0)
      : BigNumber.max(
          0,
          new BigNumber(row.feeUsd ?? ARBITRUM_RELAY_ESTIMATE_FEE_USD).minus(ARBITRUM_RELAY_ESTIMATE_FEE_USD)
        );
    const quotedBridgeFeeUnits = isWithdrawRow
      ? 0n
      : parseUnits(deps.formatDecimal(quotedBridgeFeeUsd.decimalPlaces(6, BigNumber.ROUND_CEIL)), 6);
    const expectedArrivalUnits =
      requestedUnits > quotedBridgeFeeUnits + MIN_CCTP_BURN_UNITS
        ? requestedUnits - quotedBridgeFeeUnits
        : MIN_CCTP_BURN_UNITS;
    const bpsAllowanceUnits = (expectedArrivalUnits * CCTP_ARRIVAL_FEE_TOLERANCE_BPS) / 10_000n;
    const arrivalAllowanceUnits =
      bpsAllowanceUnits > CCTP_FORWARD_MAX_FEE_UNITS ? bpsAllowanceUnits : CCTP_FORWARD_MAX_FEE_UNITS;
    const minArrivalUnits = isWithdrawRow
      ? requestedUnits
      : expectedArrivalUnits > arrivalAllowanceUnits + MIN_CCTP_BURN_UNITS
        ? expectedArrivalUnits - arrivalAllowanceUnits
        : MIN_CCTP_BURN_UNITS;
    let partialSubmittedReadyToSweep = false;

    if (balance === 0n || balance < minArrivalUnits) {
      if (row.status === 'pending' && row.restoredFromBackup !== true && !isValidRelayJobId(row.externalId)) {
        const ageMs = getNow() - row.createdAt;
        if (row.direction === 'withdraw') {
          if (deps.fetchUserNonFundingLedgerUpdates) {
            const minLedgerTime = row.createdAt - PENDING_LEDGER_LOOKBACK_MS;
            try {
              const updates = await deps.fetchUserNonFundingLedgerUpdates(
                burnerAddr,
                Math.max(0, minLedgerTime),
                undefined,
                signal
              );
              throwIfAborted(signal);
              const confirmed = updates.some(
                entry =>
                  entry.delta?.type === 'withdraw' &&
                  typeof entry.delta.usdc === 'string' &&
                  entry.time >= minLedgerTime &&
                  new BigNumber(entry.delta.usdc).abs().eq(row.amountUsd)
              );
              if (confirmed) return { status: 'submitted' } as TPoll;
              if (ageMs >= PENDING_LEDGER_NEGATIVE_FAIL_MS) {
                return withClearSubstage({
                  status: 'failed',
                  errorMessage: 'Withdrawal was not confirmed on Hyperliquid'
                });
              }
              return { status: row.status } as TPoll;
            } catch (err) {
              throwIfAborted(signal);
              if (err instanceof DOMException && err.name === 'AbortError') throw err;
            }
          }
          if (ageMs >= PENDING_UNCONFIRMED_TTL_MS) {
            return withClearSubstage({
              status: 'failed',
              errorMessage: 'Pending withdrawal timed out without Arbitrum settlement'
            });
          }
        } else if (!row.midenTxId && ageMs >= PENDING_UNCONFIRMED_TTL_MS) {
          return withClearSubstage({
            status: 'failed',
            errorMessage: 'Pending deposit timed out without Miden burn submission'
          });
        }
      } else if (
        row.status === 'submitted' &&
        row.direction === 'deposit' &&
        row.restoredFromBackup !== true &&
        !isValidRelayJobId(row.externalId)
      ) {
        const settleReferenceMs = row.updatedAt || row.createdAt;
        if (balance >= MIN_CCTP_BURN_UNITS && getNow() - settleReferenceMs >= SUBMITTED_PARTIAL_ARRIVAL_GRACE_MS) {
          partialSubmittedReadyToSweep = true;
        } else if (balance < MIN_CCTP_BURN_UNITS && getNow() - row.createdAt >= SUBMITTED_UNARRIVED_TTL_MS) {
          return withClearSubstage({
            status: 'failed',
            errorMessage: 'Submitted deposit timed out without Arbitrum settlement'
          });
        }
      }
      if (!partialSubmittedReadyToSweep) {
        return { status: row.status } as TPoll;
      }
    }

    const irisUrl = snapshot.config?.['bridge-providers'].usdcx.irisUrl ?? 'https://iris-api.circle.com';
    const burnBaseCalls = async (
      burnAmount: bigint
    ): Promise<{ approveCall: BatchCall; burnCall: BatchCall; feeTotalAmount: bigint }> => {
      if (mode === 'deposit') {
        const forwarderBytes32 = padHex(cctp.cctpForwarder.toLowerCase() as Address, { size: 32 }).toLowerCase() as Hex;
        const hookData = encodeHookFrame('hypercore-deposit', encodeAbiParameters([{ type: 'address' }], [burnerAddr]));
        const quote = await quoteCctpBurn(
          {
            sourceDomain: ARBITRUM_CIRCLE_DOMAIN,
            destinationDomain: cctp.hyperEvmDomain,
            baseUrl: irisUrl,
            amount: burnAmount,
            feeToken: cctp.usdc,
            destinationCaller: forwarderBytes32,
            hookData
          },
          signal
        );
        const approveData = encodeFunctionData({
          abi: ERC20_APPROVE_ABI,
          functionName: 'approve',
          args: [cctp.tokenMessengerWithFees, burnAmount + quote.feeTotalAmount]
        });
        const burnData = encodeFunctionData({
          abi: TOKEN_MESSENGER_WITH_FEES_ABI,
          functionName: 'depositForBurnWithHookAndFees',
          args: [
            burnAmount,
            cctp.hyperEvmDomain,
            forwarderBytes32,
            cctp.usdc,
            forwarderBytes32,
            hookData,
            { signedQuote: quote.signedQuote, refundAddress: burnerAddr }
          ]
        });
        return {
          approveCall: { to: cctp.usdc.toLowerCase() as Address, value: 0n, data: approveData },
          burnCall: { to: cctp.tokenMessengerWithFees.toLowerCase() as Address, value: 0n, data: burnData },
          feeTotalAmount: quote.feeTotalAmount
        };
      }

      return buildWithdrawHop2Calls(snapshot, cctp, row.accountId, burnerAddr, burnAmount, signal);
    };

    const availableUnits = isWithdrawRow && balance > requestedUnits ? requestedUnits : balance;
    let burnAmount = availableUnits < requestedUnits ? availableUnits : requestedUnits;
    if (burnAmount < MIN_CCTP_BURN_UNITS) {
      return withClearSubstage({
        status: 'failed',
        errorMessage: 'Arrived USDC balance is below the 1 USDC minimum for Arbitrum CCTP relay'
      });
    }
    let current = await burnBaseCalls(burnAmount);
    let relayQuote: Awaited<ReturnType<typeof fetchRelayQuote>> | undefined;
    let finalCalls: BatchCall[] = [current.approveCall, current.burnCall];

    if (account.mode === 'deduct') {
      relayQuote = await readRelayQuote(relayChain, burnerAddr, cctp.usdc, finalCalls, relay, signal);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const totalSpend = burnAmount + current.feeTotalAmount + relayQuote.fee;
        if (totalSpend <= availableUnits) break;
        const totalFee = current.feeTotalAmount + relayQuote.fee;
        if (availableUnits <= totalFee) {
          return withClearSubstage({
            status: 'failed',
            errorMessage: 'Arrived USDC balance is insufficient to cover CCTP and relay fees'
          });
        }
        const clampedBurn = availableUnits - totalFee;
        if (clampedBurn < MIN_CCTP_BURN_UNITS) {
          return withClearSubstage({
            status: 'failed',
            errorMessage: 'Arrived USDC balance is below the 1 USDC minimum after CCTP and relay fees'
          });
        }
        burnAmount = clampedBurn;
        current = await burnBaseCalls(burnAmount);
        finalCalls = [current.approveCall, current.burnCall];
        relayQuote = await readRelayQuote(relayChain, burnerAddr, cctp.usdc, finalCalls, relay, signal);
      }
      if (burnAmount + current.feeTotalAmount + relayQuote.fee > availableUnits) {
        return withClearSubstage({
          status: 'failed',
          errorMessage: 'Arrived USDC balance cannot cover CCTP and relay fees'
        });
      }
      finalCalls = [
        current.approveCall,
        current.burnCall,
        buildFeeCall({
          token: cctp.usdc.toLowerCase() as Address,
          recipient: relayQuote.recipient.toLowerCase() as Address,
          amount: relayQuote.fee
        })
      ];
    } else if (burnAmount + current.feeTotalAmount > availableUnits) {
      if (availableUnits <= current.feeTotalAmount) {
        return withClearSubstage({
          status: 'failed',
          errorMessage: 'Arrived USDC balance is insufficient to cover CCTP fees'
        });
      }
      const clampedBurn = availableUnits - current.feeTotalAmount;
      if (clampedBurn < MIN_CCTP_BURN_UNITS) {
        return withClearSubstage({
          status: 'failed',
          errorMessage: 'Arrived USDC balance is below the 1 USDC minimum after CCTP fees'
        });
      }
      burnAmount = clampedBurn;
      current = await burnBaseCalls(burnAmount);
      if (burnAmount + current.feeTotalAmount > availableUnits) {
        return withClearSubstage({
          status: 'failed',
          errorMessage: 'Arrived USDC balance cannot cover CCTP fees'
        });
      }
      finalCalls = [current.approveCall, current.burnCall];
    }

    let authorization: RelayAuthorization | undefined;
    if (account.needsAuthorization) {
      const authRes = await signBurnerOp(
        row.accountId,
        row.burnerIndex,
        { op: 'authorization', chainId: cctp.chainId, nonce: account.authorizationNonce },
        signal
      );
      if (authRes.op !== 'authorization') throw new Error('Expected authorization signature');
      authorization = authRes.authorization;
    }

    const batchNonce = batchNonceOf(relayQuote?.sequence ?? account.sequence);
    const deadlineSec = Math.floor(getNow() / 1000) + DEFAULT_RELAY_DEADLINE_SEC;
    const signBatchReq: RelaySignRequest = {
      op: 'batch',
      chainId: cctp.chainId,
      calls: finalCalls.map(c => ({ to: c.to, value: c.value.toString(), data: c.data })),
      batchNonce: batchNonce.toString(),
      salt: account.salt,
      deadline: deadlineSec
    };
    const signedBatch = await signBurnerOp(row.accountId, row.burnerIndex, signBatchReq, signal);
    if (signedBatch.op !== 'batch') throw new Error('Expected batch signature');

    const preDispatchJobId = isValidRelayJobId(signedBatch.digest) ? signedBatch.digest : undefined;
    if (preDispatchJobId && row.externalId !== preDispatchJobId) {
      await deps.transferStore.update(row.id, {
        externalId: preDispatchJobId,
        updatedAt: getNow(),
        ...(closeOnlyRefund ? { errorMessage: CCTP_CLOSE_ONLY_REFUND_NOTE } : {})
      } as Partial<TRow>);
      throwIfAborted(signal);
    }

    const job = await postRelay(
      {
        chainId: cctp.chainId,
        evmAddress: burnerAddr,
        calls: finalCalls,
        batchNonce,
        salt: account.salt,
        deadline: BigInt(deadlineSec),
        signature: signedBatch.signature,
        ...(authorization ? { authorization } : {}),
        ...(relayQuote ? { quote: relayQuote } : {})
      },
      relay,
      signal
    );

    if (job.state === 'succeeded') {
      if (closeOnlyRefund) {
        return withClearSubstage({ status: 'refunded', externalId: job.id, txHash: job.txHash });
      }
      const custom = deps.onRelayJobSucceeded?.({
        row,
        mode,
        closeOnlyRefund: false,
        jobId: job.id,
        txHash: job.txHash,
        now: getNow()
      });
      if (custom) return custom;
      return withClearSubstage({ status: 'completed', externalId: job.id, txHash: job.txHash });
    }
    return withClearSubstage({
      status: job.state === 'pending' ? 'settling' : 'failed',
      externalId: job.id,
      txHash: job.txHash,
      ...(closeOnlyRefund && job.state === 'pending' ? { errorMessage: CCTP_CLOSE_ONLY_REFUND_NOTE } : {})
    });
  }

  function relayArbitrumBatch(
    row: TRow,
    snapshot: BridgeConfigSnapshot,
    mode: 'deposit' | 'withdraw',
    closeOnlyRefund: boolean,
    outerSignal?: AbortSignal
  ): Promise<TPoll> {
    throwIfAborted(outerSignal);
    return withPerpsMutex(
      `${deps.relayMutexPrefix}:${row.burnerAddress.toLowerCase()}`,
      innerSignal =>
        withLinkedSignal(outerSignal, innerSignal, signal =>
          relayArbitrumBatchUnlocked(row, snapshot, mode, closeOnlyRefund, signal)
        ),
      deps.relayMutexTimeoutMs ?? PERPS_CCTP_RELAY_MUTEX_TIMEOUT_MS
    );
  }

  return {
    rail: 'usdcx-cctp' as const,

    isAvailable(snapshot: BridgeConfigSnapshot, direction: 'deposit' | 'withdraw') {
      try {
        const { cctp } = deps.assertValidConfig(snapshot);
        if (direction === 'deposit') {
          return deps.isDepositAvailable(snapshot);
        }
        return resolveArbitrumWithdrawExecutorSource(snapshot, cctp) !== null;
      } catch {
        return false;
      }
    },

    getMinWithdrawUsd: () => deps.minWithdrawUsd,

    async quoteDeposit(input: {
      snapshot: BridgeConfigSnapshot;
      accountPublicKey: string;
      burnerAddress: Address;
      amountUsd: string;
      burnerActivated: boolean;
    }) {
      const { cctp } = deps.assertValidConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(deps.minDepositUsd)) {
        throw new RangeError(`Minimum Arbitrum deposit is $${deps.minDepositUsd}`);
      }
      const feeEst = await estimateBurnFee(input.accountPublicKey, cctp.chainId);
      if (feeEst.outcome === 'failed') {
        throw new Error(`Unable to estimate Miden USDCx burn fee: ${feeEst.failure ?? 'unknown'}`);
      }
      const amountUnits = parseUnits(input.amountUsd, 6);
      const bridgeFeeUsd = await resolveDepositBridgeFeeUsd(input, cctp, amountUnits);
      const relayFeeUsd = new BigNumber(ARBITRUM_RELAY_ESTIMATE_FEE_USD);
      const totalFeeUsd = bridgeFeeUsd.plus(relayFeeUsd);
      const activationFee = input.burnerActivated ? 0 : deps.activationFeeUsd;
      const net = BigNumber.max(0, gross.minus(totalFeeUsd).minus(activationFee));
      return {
        rail: 'usdcx-cctp' as const,
        direction: 'deposit' as const,
        inputAmountUsd: deps.formatDecimal(gross),
        feeUsd: deps.formatDecimal(totalFeeUsd),
        activationFeeUsd: deps.formatDecimal(activationFee),
        estimatedNetUsd: deps.formatDecimal(net),
        estimatedSeconds: 90
      };
    },

    async executeDeposit(input: {
      snapshot: BridgeConfigSnapshot;
      accountPublicKey: string;
      burnerIndex: number;
      burnerAddress: Address;
      burnerActivated: boolean;
      amountUsd: string;
      returnPath?: string;
    }) {
      const { cctp } = deps.assertValidConfig(input.snapshot);
      const venue: MarketDepositVenue = deps.label === 'Predictions' ? 'predictions' : 'perps';
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(deps.minDepositUsd)) {
        throw new RangeError(`Minimum Arbitrum deposit is $${deps.minDepositUsd}`);
      }
      const result = await withPerpsMutex(
        `${deps.relayMutexPrefix}:${input.burnerAddress.toLowerCase()}`,
        async signal => {
          const active = await listNonTerminalWithAbort(input.accountPublicKey, input.burnerAddress, signal);
          if (active.length > 0) {
            throw new Error('Another Arbitrum CCTP transfer is already active on this burner; wait for it to finish');
          }
          const feeEst = await awaitWithAbort(estimateBurnFee(input.accountPublicKey, cctp.chainId), signal);
          if (feeEst.outcome !== 'measured') {
            throw new Error('Miden USDCx burn fee reserve unavailable');
          }
          throwIfAborted(signal);
          const faucetId = getUsdcxFaucetId();
          const amountBase = parseUnits(input.amountUsd, 6);
          const bridgeFeeUsd = await awaitWithAbort(resolveDepositBridgeFeeUsd(input, cctp, amountBase), signal);
          throwIfAborted(signal);
          const totalFeeUsd = bridgeFeeUsd.plus(ARBITRUM_RELAY_ESTIMATE_FEE_USD);
          const now = getNow();
          const activationFee = input.burnerActivated ? 0 : deps.activationFeeUsd;
          const expectedNetUsd = deps.formatDecimal(
            BigNumber.max(0, new BigNumber(input.amountUsd).minus(totalFeeUsd).minus(activationFee))
          );
          const suffix = Math.random().toString(36).slice(2, 8);
          const transferId = `${deps.depositIdPrefix}-${input.burnerIndex}-${now}-${suffix}`;
          const pendingRow = {
            id: transferId,
            accountId: input.accountPublicKey,
            burnerIndex: input.burnerIndex,
            burnerAddress: input.burnerAddress,
            direction: 'deposit',
            rail: 'usdcx-cctp',
            status: 'pending',
            amountUsd: deps.formatDecimal(input.amountUsd),
            feeUsd: deps.formatDecimal(totalFeeUsd),
            expectedNetUsd,
            createdAt: now,
            updatedAt: now
          } as TRow;
          await deps.transferStore.add(pendingRow);

          let midenTxId: string;
          try {
            throwIfAborted(signal);
            midenTxId = await initiateBurn({
              senderPublicKey: input.accountPublicKey,
              faucetId,
              amount: amountBase,
              destinationAddress: input.burnerAddress,
              destinationChainId: cctp.chainId,
              networkFeeBudget: {
                faucetId: feeEst.faucetId,
                maxAmount: feeEst.reserve.toString(),
                scope: feeEst.scope
              },
              signal,
              marketDeposit: {
                venue,
                transferId,
                burnerIndex: input.burnerIndex,
                burnerAddress: input.burnerAddress,
                rail: 'usdcx-cctp',
                amountUsd: deps.formatDecimal(input.amountUsd),
                expectedNetUsd,
                ...(input.returnPath ? { returnPath: input.returnPath } : {})
              }
            });
          } catch (err) {
            await deps.markFailedBestEffort(transferId, err, getNow());
            throw err;
          }

          const updatedAt = getNow();
          await deps.transferStore.update(transferId, {
            status: 'submitted',
            midenTxId,
            updatedAt
          } as Partial<TRow>);
          return {
            transfer: {
              ...pendingRow,
              status: 'submitted',
              midenTxId,
              updatedAt
            } as TRow
          };
        },
        deps.relayMutexTimeoutMs
      );
      if (deps.wakeTransactionProcessor) {
        try {
          await deps.wakeTransactionProcessor();
        } catch (err) {
          console.warn(
            `[${deps.label.toLowerCase()}] Failed to wake Miden transaction processor after USDCx CCTP deposit:`,
            err
          );
        }
      }
      return result;
    },

    async quoteWithdraw(input: {
      snapshot: BridgeConfigSnapshot;
      accountPublicKey: string;
      burnerAddress: Address;
      amountUsd: string;
    }) {
      const { cctp, relay, relayChain } = deps.assertValidConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(deps.minWithdrawUsd)) {
        throw new RangeError(`Minimum Arbitrum withdrawal is $${deps.minWithdrawUsd}`);
      }
      const expectedNetUsd = BigNumber.max(0, gross.minus(deps.withdraw3FeeUsd));
      const expectedNetUnits = parseUnits(deps.formatDecimal(expectedNetUsd.decimalPlaces(6, BigNumber.ROUND_DOWN)), 6);
      const hop2FeeUnits = await estimateWithdrawHop2FeeUnits(
        input.snapshot,
        cctp,
        relay,
        relayChain,
        input.accountPublicKey,
        input.burnerAddress.toLowerCase() as Address,
        expectedNetUnits
      );
      const fee = new BigNumber(deps.withdraw3FeeUsd).plus(formatUnits(hop2FeeUnits, 6));
      return {
        rail: 'usdcx-cctp' as const,
        direction: 'withdraw' as const,
        inputAmountUsd: deps.formatDecimal(gross),
        feeUsd: deps.formatDecimal(fee),
        activationFeeUsd: '0',
        estimatedNetUsd: deps.formatDecimal(BigNumber.max(0, gross.minus(fee))),
        estimatedSeconds: 180
      };
    },

    executeWithdraw(input: {
      snapshot: BridgeConfigSnapshot;
      accountPublicKey: string;
      burnerIndex: number;
      burnerAddress: Address;
      amountUsd: string;
      slippageBps: number;
      credential?: string;
      platformCredential?: PlatformAuthCredential;
    }) {
      return deps.executeWithdrawCustom(input, { listNonTerminalWithAbort, estimateWithdrawHop2FeeUnits });
    },

    async pollTransferStatus(
      row: TRow,
      snapshot: BridgeConfigSnapshot,
      opts?: { closeOnly?: boolean; signal?: AbortSignal }
    ) {
      const signal = opts?.signal;
      throwIfAborted(signal);
      const resolveNonCustomPoll = async (): Promise<TPoll> => {
        if (row.restoredFromBackup === true || row.status === 'restored') {
          if (!isValidRelayJobId(row.externalId)) {
            return { status: 'restored' } as TPoll;
          }
          return pollRelayJobReadOnly(row.externalId, row, snapshot, 'restored', signal);
        }
        const customSubstage = await deps.pollCustomSubstage?.(row, snapshot, opts);
        if (customSubstage) {
          return customSubstage;
        }
        const isRefund = row.direction === 'deposit' && row.errorMessage === CCTP_CLOSE_ONLY_REFUND_NOTE;
        const successStatus = isRefund ? 'refunded' : 'completed';
        if (isValidRelayJobId(row.externalId)) {
          try {
            const recovered = await pollRelayJobReadOnly(
              row.externalId,
              row,
              snapshot,
              'settling',
              signal,
              successStatus,
              isRefund
            );
            if (recovered.status !== 'failed') {
              return recovered;
            }
            const { cctp, relay, relayChain } = deps.assertValidConfig(snapshot);
            const account = await readRelayAccount(
              relayChain,
              row.burnerAddress.toLowerCase() as Address,
              [cctp.usdc],
              relay,
              signal
            );
            if ((account.balances[0]?.balance ?? 0n) < MIN_CCTP_BURN_UNITS) {
              return recovered;
            }
          } catch (err) {
            throwIfAborted(signal);
            if (!isRelayNotFoundError(err)) {
              throw err;
            }
          }
        }
        const closeOnlyRefund = isRefund || (opts?.closeOnly === true && row.direction === 'deposit');
        const mode = closeOnlyRefund ? 'withdraw' : row.direction;
        return relayArbitrumBatch(row, snapshot, mode, closeOnlyRefund, signal);
      };
      const rawPoll = await resolveNonCustomPoll();
      if (
        rawPoll.clearSubstage &&
        (rawPoll.status === 'failed' || rawPoll.status === 'refunded') &&
        isHyperCoreSubstage(row.substage)
      ) {
        const { clearSubstage: _omit, ...rest } = rawPoll;
        return rest as TPoll;
      }
      return rawPoll;
    }
  };
}
