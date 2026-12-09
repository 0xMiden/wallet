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
import type { IPerpsTransfer } from 'lib/miden/db/types';
import { PERPS_HYPERCORE_ACTIVATION_FEE_USD, PERPS_WITHDRAW3_FEE_USD } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { awaitWithAbort, throwIfAborted, withLinkedSignal, withPerpsMutex } from 'lib/perps/lock';
import { formatPerpsDecimal } from 'lib/perps/precision';
import type { PerpsSignerPort } from 'lib/perps/signing';
import { perpsTradeAvailability } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { RelayChainConfig, RelayConfig } from 'lib/remote-config/schema';
import { selectPerpsConfig, selectPerpsRelayConfig } from 'lib/remote-config/values';
import type { RelaySignRequest } from 'lib/shared/types';
import { initiateUsdcxBurn } from 'lib/usdcx/burn';
import { estimateUsdcxBurnFeeReserve } from 'lib/usdcx/burn-fee';
import { fetchCctpBurnQuote } from 'lib/usdcx/cctp';
import type { UsdcxExecutorSource } from 'lib/usdcx/constant';
import { buildDepositForBurnWithHookAndFeesArgs, buildExecutorBurnIntent, encodeHookFrame } from 'lib/usdcx/executor';
import { ERC20_APPROVE_ABI, TOKEN_MESSENGER_WITH_FEES_ABI } from 'lib/usdcx/protocol';
import { midenAccountRefToXReserveRecipient } from 'lib/usdcx/recipient';
import { requireUsdcxFaucetId } from 'lib/usdcx/withdrawal';

import {
  buildDexiePerpsTransferStore,
  isAmbiguousHyperliquidError,
  markPerpsTransferFailedBestEffort,
  wakePerpsMidenTransactionProcessor,
  type PerpsFundingAdapter,
  type PerpsFundingDepositInput,
  type PerpsFundingExecutionResult,
  type PerpsFundingPollOptions,
  type PerpsFundingPollResult,
  type PerpsFundingWithdrawInput,
  type PerpsTransferStore
} from './adapter';

export const HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2: Address = '0x1baAbB04529D43a73232B713C0FE471f7c7334d5';
export const CIRCLE_ARBITRUM_SEPOLIA_USDC: Address = '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d';

export const PERPS_CCTP_MIN_DEPOSIT_USD = 2;
export const PERPS_CCTP_MIN_WITHDRAW_USD = 2.5;

const ARBITRUM_CIRCLE_DOMAIN = 3;
const CCTP_FORWARD_MAX_FEE_UNITS = 500_000n;
const CCTP_ARRIVAL_FEE_TOLERANCE_BPS = 200n;
const MIN_CCTP_BURN_UNITS = 1_000_000n;
const SMALL_BURN_QUOTE_THRESHOLD_UNITS = 5_000_000n;
const SUBMITTED_PARTIAL_ARRIVAL_GRACE_MS = 600_000;
const SUBMITTED_UNARRIVED_TTL_MS = 3_600_000;
const ARBITRUM_RELAY_ESTIMATE_FEE_USD = '0.025';
const DEFAULT_RELAY_DEADLINE_SEC = 10 * 60;
export const PERPS_CCTP_RELAY_MUTEX_TIMEOUT_MS = 60_000;
const RELAY_JOB_ID_REGEX = /^0x[0-9a-fA-F]{64}$/;
const CLOSE_ONLY_REFUND_NOTE = 'Returning Arbitrum USDC to Miden (Close-Only mode)';
const PENDING_LEDGER_LOOKBACK_MS = 5_000;
const PENDING_LEDGER_NEGATIVE_FAIL_MS = 120_000;
const PENDING_UNCONFIRMED_TTL_MS = 600_000;

function isValidRelayJobId(value: string | undefined): value is Hex {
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

export interface UsdcxCctpArbitrumAdapterDeps {
  exchangeClient: PerpsExchangeClient;
  infoClient?: PerpsInfoClient;
  signer: PerpsSignerPort;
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
  }) => Promise<{ signedQuote: Hex; feeTotalAmount: bigint }>;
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
  transferStore?: PerpsTransferStore;
  wakeTransactionProcessor?: () => void | Promise<void>;
  getRemoteRecipientHex?: (accountPublicKey: string) => Hex;
  getNow?: () => number;
}

function assertValidPerpsCctpConfig(snapshot: BridgeConfigSnapshot) {
  const perps = selectPerpsConfig(snapshot);
  const cctp = perps?.funding?.cctp;
  const relay = selectPerpsRelayConfig(snapshot);
  if (!perps || !cctp || !relay) {
    throw new Error('Perps Arbitrum CCTP funding is unavailable');
  }
  if (cctp.usdc.toLowerCase() === zeroAddress) {
    throw new Error('Perps Arbitrum CCTP USDC address is unconfigured');
  }
  if (perps.isTestnet && cctp.chainId === 421614) {
    if (cctp.usdc.toLowerCase() === CIRCLE_ARBITRUM_SEPOLIA_USDC.toLowerCase()) {
      throw new Error(
        `Arbitrum Sepolia Perps CCTP requires Hyperliquid USDC2 (${HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2}), not Circle testnet USDC`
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
  return { perps, cctp: normalizedCctp, relay, relayChain };
}

function resolveArbitrumWithdrawExecutorSource(
  snapshot: BridgeConfigSnapshot,
  cctp: ReturnType<typeof assertValidPerpsCctpConfig>['cctp']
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

export function buildUsdcxCctpArbitrumAdapter(deps: UsdcxCctpArbitrumAdapterDeps): PerpsFundingAdapter {
  const estimateBurnFee = deps.estimateBurnFee ?? estimateUsdcxBurnFeeReserve;
  const initiateBurn = deps.initiateBurn ?? initiateUsdcxBurn;
  const getUsdcxFaucetId = deps.getUsdcxFaucetId ?? requireUsdcxFaucetId;
  const transferStore = deps.transferStore ?? buildDexiePerpsTransferStore();
  const wakeTransactionProcessor = deps.wakeTransactionProcessor ?? wakePerpsMidenTransactionProcessor;
  const getRemoteRecipient = deps.getRemoteRecipientHex ?? midenAccountRefToXReserveRecipient;
  const getNow = deps.getNow ?? (() => Date.now());

  const fetchCctp =
    deps.fetchCctpQuote ??
    (params =>
      fetchCctpBurnQuote(params.sourceDomain, params.destinationDomain, {
        baseUrl: params.baseUrl,
        amount: params.amount,
        feeToken: params.feeToken,
        destinationCaller: params.destinationCaller,
        hookData: params.hookData,
        fast: true
      }));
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
    const signPromise = deps.signer.perpsSignBurnerEvmOp(accountId, burnerIndex, req);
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
  ): Promise<IPerpsTransfer[]> => {
    throwIfAborted(signal);
    const rows = await awaitWithAbort(
      Promise.resolve(transferStore.listNonTerminalByBurner?.(accountId, burnerAddress) ?? []),
      signal
    );
    throwIfAborted(signal);
    return rows;
  };
  const readRelayJob = (query: Parameters<typeof fetchRelayJob>[0], relay: RelayConfig, signal?: AbortSignal) => {
    throwIfAborted(signal);
    return deps.fetchRelayJobFn
      ? deps.fetchRelayJobFn(query, relay, signal)
      : fetchRelayJob(query, { baseUrl: relay.baseUrl, signal });
  };

  async function buildWithdrawHop2Calls(
    snapshot: BridgeConfigSnapshot,
    cctp: ReturnType<typeof assertValidPerpsCctpConfig>['cctp'],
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
    const quotePromise = fetchCctp({
      sourceDomain: source.domain,
      destinationDomain: source.target.domain,
      baseUrl: source.irisApi,
      amount: intent.value,
      feeToken: cctp.usdc,
      destinationCaller: intent.destinationCaller,
      hookData: intent.hookData
    });
    const quote = signal ? await awaitWithAbort(quotePromise, signal) : await quotePromise;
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
    cctp: ReturnType<typeof assertValidPerpsCctpConfig>['cctp'],
    relay: ReturnType<typeof assertValidPerpsCctpConfig>['relay'],
    relayChain: ReturnType<typeof assertValidPerpsCctpConfig>['relayChain'],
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

  async function pollRelayJobReadOnly(
    externalId: Hex,
    snapshot: BridgeConfigSnapshot,
    pendingStatus: 'settling' | 'restored',
    signal?: AbortSignal,
    successStatus: 'completed' | 'refunded' = 'completed',
    includeRefundNote = false
  ): Promise<PerpsFundingPollResult> {
    const { cctp, relay } = assertValidPerpsCctpConfig(snapshot);
    const job = await readRelayJob({ id: externalId, chainId: cctp.chainId }, relay, signal);
    throwIfAborted(signal);
    const status =
      job.state === 'succeeded' ? successStatus : job.state === 'pending' ? pendingStatus : ('failed' as const);
    return {
      status,
      externalId: job.id,
      txHash: job.txHash,
      ...(includeRefundNote && job.state === 'pending' ? { errorMessage: CLOSE_ONLY_REFUND_NOTE } : {})
    };
  }

  async function relayArbitrumBatchUnlocked(
    row: IPerpsTransfer,
    snapshot: BridgeConfigSnapshot,
    mode: 'deposit' | 'withdraw',
    closeOnlyRefund: boolean,
    signal: AbortSignal
  ): Promise<PerpsFundingPollResult> {
    const { cctp, relay, relayChain } = assertValidPerpsCctpConfig(snapshot);
    if (closeOnlyRefund && !resolveArbitrumWithdrawExecutorSource(snapshot, cctp)) {
      return { status: 'failed', errorMessage: 'Missing Arbitrum xReserve executor config for withdrawal' };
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
      return { status: row.status };
    }

    const account = await readRelayAccount(relayChain, burnerAddr, [cctp.usdc], relay, signal);
    const balance = account.balances[0]?.balance ?? 0n;
    const isWithdrawRow = row.direction === 'withdraw';
    const requestedUnits = isWithdrawRow
      ? parseUnits(
          formatPerpsDecimal(
            (row.expectedNetUsd !== undefined
              ? BigNumber.max(0, new BigNumber(row.expectedNetUsd))
              : BigNumber.max(0, new BigNumber(row.amountUsd).minus(PERPS_WITHDRAW3_FEE_USD))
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
      : parseUnits(formatPerpsDecimal(quotedBridgeFeeUsd.decimalPlaces(6, BigNumber.ROUND_CEIL)), 6);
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
          if (deps.infoClient) {
            const minLedgerTime = row.createdAt - PENDING_LEDGER_LOOKBACK_MS;
            try {
              const updates = await deps.infoClient.fetchUserNonFundingLedgerUpdates(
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
              if (confirmed) {
                return { status: 'submitted' };
              }
              if (ageMs >= PENDING_LEDGER_NEGATIVE_FAIL_MS) {
                return { status: 'failed', errorMessage: 'Withdrawal was not confirmed on Hyperliquid' };
              }
              return { status: row.status };
            } catch (err) {
              throwIfAborted(signal);
              if (err instanceof DOMException && err.name === 'AbortError') {
                throw err;
              }
            }
          }
          if (ageMs >= PENDING_UNCONFIRMED_TTL_MS) {
            return { status: 'failed', errorMessage: 'Pending withdrawal timed out without Arbitrum settlement' };
          }
        } else if (!row.midenTxId && ageMs >= PENDING_UNCONFIRMED_TTL_MS) {
          return { status: 'failed', errorMessage: 'Pending deposit timed out without Miden burn submission' };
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
          return { status: 'failed', errorMessage: 'Submitted deposit timed out without Arbitrum settlement' };
        }
      }
      if (!partialSubmittedReadyToSweep) {
        return { status: row.status };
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

    // Reserve conservative 0.05 USDC headroom for deduct fee + forward fee if full balance arrived
    // On withdrawals, never sweep more than requestedUnits (expectedNetUsd) even if the burner holds other funds.
    const availableUnits = isWithdrawRow && balance > requestedUnits ? requestedUnits : balance;
    let burnAmount = availableUnits < requestedUnits ? availableUnits : requestedUnits;
    if (burnAmount < MIN_CCTP_BURN_UNITS) {
      return {
        status: 'failed',
        errorMessage: 'Arrived USDC balance is below the 1 USDC minimum for Arbitrum CCTP relay'
      };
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
          return {
            status: 'failed',
            errorMessage: 'Arrived USDC balance is insufficient to cover CCTP and relay fees'
          };
        }
        const clampedBurn = availableUnits - totalFee;
        if (clampedBurn < MIN_CCTP_BURN_UNITS) {
          return {
            status: 'failed',
            errorMessage: 'Arrived USDC balance is below the 1 USDC minimum after CCTP and relay fees'
          };
        }
        burnAmount = clampedBurn;
        current = await burnBaseCalls(burnAmount);
        finalCalls = [current.approveCall, current.burnCall];
        relayQuote = await readRelayQuote(relayChain, burnerAddr, cctp.usdc, finalCalls, relay, signal);
      }
      if (burnAmount + current.feeTotalAmount + relayQuote.fee > availableUnits) {
        return {
          status: 'failed',
          errorMessage: 'Arrived USDC balance cannot cover CCTP and relay fees'
        };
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
        return {
          status: 'failed',
          errorMessage: 'Arrived USDC balance is insufficient to cover CCTP fees'
        };
      }
      const clampedBurn = availableUnits - current.feeTotalAmount;
      if (clampedBurn < MIN_CCTP_BURN_UNITS) {
        return {
          status: 'failed',
          errorMessage: 'Arrived USDC balance is below the 1 USDC minimum after CCTP fees'
        };
      }
      burnAmount = clampedBurn;
      current = await burnBaseCalls(burnAmount);
      if (burnAmount + current.feeTotalAmount > availableUnits) {
        return {
          status: 'failed',
          errorMessage: 'Arrived USDC balance cannot cover CCTP fees'
        };
      }
      finalCalls = [current.approveCall, current.burnCall];
    }

    let authorization: RelayAuthorization | undefined;
    if (account.needsAuthorization) {
      const authRes = await signBurnerOp(
        row.accountId,
        row.burnerIndex,
        {
          op: 'authorization',
          chainId: cctp.chainId,
          nonce: account.authorizationNonce
        },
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
      await transferStore.update(row.id, {
        externalId: preDispatchJobId,
        updatedAt: getNow(),
        ...(closeOnlyRefund ? { errorMessage: CLOSE_ONLY_REFUND_NOTE } : {})
      });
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

    return {
      status:
        job.state === 'succeeded'
          ? closeOnlyRefund
            ? ('refunded' as const)
            : ('completed' as const)
          : job.state === 'pending'
            ? ('settling' as const)
            : ('failed' as const),
      externalId: job.id,
      txHash: job.txHash,
      ...(closeOnlyRefund && job.state === 'pending' ? { errorMessage: CLOSE_ONLY_REFUND_NOTE } : {})
    };
  }

  function relayArbitrumBatch(
    row: IPerpsTransfer,
    snapshot: BridgeConfigSnapshot,
    mode: 'deposit' | 'withdraw',
    closeOnlyRefund: boolean,
    outerSignal?: AbortSignal
  ): Promise<PerpsFundingPollResult> {
    throwIfAborted(outerSignal);
    return withPerpsMutex(
      `perps-relay:${row.burnerAddress.toLowerCase()}`,
      innerSignal =>
        withLinkedSignal(outerSignal, innerSignal, signal =>
          relayArbitrumBatchUnlocked(row, snapshot, mode, closeOnlyRefund, signal)
        ),
      PERPS_CCTP_RELAY_MUTEX_TIMEOUT_MS
    );
  }

  async function resolveDepositBridgeFeeUsd(
    input: PerpsFundingDepositInput,
    cctp: ReturnType<typeof assertValidPerpsCctpConfig>['cctp'],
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

  return {
    rail: 'usdcx-cctp',

    isAvailable(snapshot, direction) {
      try {
        const { cctp } = assertValidPerpsCctpConfig(snapshot);
        if (direction === 'deposit') {
          return perpsTradeAvailability(snapshot).state === 'available';
        }
        return resolveArbitrumWithdrawExecutorSource(snapshot, cctp) !== null; // Close-Only safe exits bypass features.relayDeposit
      } catch {
        return false;
      }
    },

    getMinWithdrawUsd: () => PERPS_CCTP_MIN_WITHDRAW_USD,

    async quoteDeposit(input: PerpsFundingDepositInput) {
      const { cctp } = assertValidPerpsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PERPS_CCTP_MIN_DEPOSIT_USD)) {
        throw new RangeError(`Minimum Arbitrum deposit is $${PERPS_CCTP_MIN_DEPOSIT_USD}`);
      }
      const feeEst = await estimateBurnFee(input.accountPublicKey, cctp.chainId);
      if (feeEst.outcome === 'failed') {
        throw new Error(`Unable to estimate Miden USDCx burn fee: ${feeEst.failure ?? 'unknown'}`);
      }
      const amountUnits = parseUnits(input.amountUsd, 6);
      const bridgeFeeUsd = await resolveDepositBridgeFeeUsd(input, cctp, amountUnits);
      // Estimate typical Arbitrum L2 USDC deduct relay fee (~0.025 USDC conservative display) + Circle bridge fee
      const relayFeeUsd = new BigNumber(ARBITRUM_RELAY_ESTIMATE_FEE_USD);
      const totalFeeUsd = bridgeFeeUsd.plus(relayFeeUsd);
      const activationFee = input.burnerActivated ? 0 : PERPS_HYPERCORE_ACTIVATION_FEE_USD;
      const net = BigNumber.max(0, gross.minus(totalFeeUsd).minus(activationFee));
      return {
        rail: 'usdcx-cctp',
        direction: 'deposit',
        inputAmountUsd: formatPerpsDecimal(gross),
        feeUsd: formatPerpsDecimal(totalFeeUsd),
        activationFeeUsd: formatPerpsDecimal(activationFee),
        estimatedNetUsd: formatPerpsDecimal(net),
        estimatedSeconds: 90
      };
    },

    async executeDeposit(input: PerpsFundingDepositInput) {
      const { cctp } = assertValidPerpsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PERPS_CCTP_MIN_DEPOSIT_USD)) {
        throw new RangeError(`Minimum Arbitrum deposit is $${PERPS_CCTP_MIN_DEPOSIT_USD}`);
      }
      const result = await withPerpsMutex<PerpsFundingExecutionResult>(
        `perps-relay:${input.burnerAddress.toLowerCase()}`,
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
          const activationFee = input.burnerActivated ? 0 : PERPS_HYPERCORE_ACTIVATION_FEE_USD;
          const suffix = Math.random().toString(36).slice(2, 8);
          const transferId = `perps-cctp-dep-${input.burnerIndex}-${now}-${suffix}`;
          const pendingRow: IPerpsTransfer = {
            id: transferId,
            accountId: input.accountPublicKey,
            burnerIndex: input.burnerIndex,
            burnerAddress: input.burnerAddress,
            direction: 'deposit',
            rail: 'usdcx-cctp',
            status: 'pending',
            amountUsd: formatPerpsDecimal(input.amountUsd),
            feeUsd: formatPerpsDecimal(totalFeeUsd),
            expectedNetUsd: formatPerpsDecimal(
              BigNumber.max(0, new BigNumber(input.amountUsd).minus(totalFeeUsd).minus(activationFee))
            ),
            createdAt: now,
            updatedAt: now
          };
          await transferStore.add(pendingRow);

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
              signal
            });
          } catch (err) {
            await markPerpsTransferFailedBestEffort(transferStore, transferId, err, getNow());
            throw err;
          }

          const updatedAt = getNow();
          await transferStore.update(transferId, {
            status: 'submitted',
            midenTxId,
            updatedAt
          });
          return {
            transfer: {
              ...pendingRow,
              status: 'submitted',
              midenTxId,
              updatedAt
            }
          };
        }
      );
      try {
        await wakeTransactionProcessor();
      } catch (err) {
        console.warn('[perps] Failed to wake Miden transaction processor after USDCx CCTP deposit:', err);
      }
      return result;
    },

    async quoteWithdraw(input: PerpsFundingWithdrawInput) {
      const { cctp, relay, relayChain } = assertValidPerpsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PERPS_CCTP_MIN_WITHDRAW_USD)) {
        throw new RangeError(`Minimum Arbitrum withdrawal is $${PERPS_CCTP_MIN_WITHDRAW_USD}`);
      }
      const expectedNetUsd = BigNumber.max(0, gross.minus(PERPS_WITHDRAW3_FEE_USD));
      const expectedNetUnits = parseUnits(formatPerpsDecimal(expectedNetUsd.decimalPlaces(6, BigNumber.ROUND_DOWN)), 6);
      const hop2FeeUnits = await estimateWithdrawHop2FeeUnits(
        input.snapshot,
        cctp,
        relay,
        relayChain,
        input.accountPublicKey,
        input.burnerAddress.toLowerCase() as Address,
        expectedNetUnits
      );
      const fee = new BigNumber(PERPS_WITHDRAW3_FEE_USD).plus(formatUnits(hop2FeeUnits, 6));
      return {
        rail: 'usdcx-cctp',
        direction: 'withdraw',
        inputAmountUsd: formatPerpsDecimal(gross),
        feeUsd: formatPerpsDecimal(fee),
        activationFeeUsd: '0',
        estimatedNetUsd: formatPerpsDecimal(BigNumber.max(0, gross.minus(fee))),
        estimatedSeconds: 180
      };
    },

    async executeWithdraw(input: PerpsFundingWithdrawInput) {
      const { perps, cctp, relay, relayChain } = assertValidPerpsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PERPS_CCTP_MIN_WITHDRAW_USD)) {
        throw new RangeError(`Minimum Arbitrum withdrawal is $${PERPS_CCTP_MIN_WITHDRAW_USD}`);
      }
      return withPerpsMutex(
        `perps-relay:${input.burnerAddress.toLowerCase()}`,
        async signal => {
          const active = await listNonTerminalWithAbort(input.accountPublicKey, input.burnerAddress, signal);
          if (active.length > 0) {
            throw new Error('Another Arbitrum CCTP transfer is already active on this burner; wait for it to finish');
          }
          throwIfAborted(signal);
          const expectedNetUsd = BigNumber.max(0, gross.minus(PERPS_WITHDRAW3_FEE_USD));
          const expectedNetUnits = parseUnits(
            formatPerpsDecimal(expectedNetUsd.decimalPlaces(6, BigNumber.ROUND_DOWN)),
            6
          );
          const hop2FeeUnits = await estimateWithdrawHop2FeeUnits(
            input.snapshot,
            cctp,
            relay,
            relayChain,
            input.accountPublicKey,
            input.burnerAddress.toLowerCase() as Address,
            expectedNetUnits,
            signal
          );
          throwIfAborted(signal);
          if (expectedNetUnits <= hop2FeeUnits || expectedNetUnits - hop2FeeUnits < MIN_CCTP_BURN_UNITS) {
            throw new RangeError('Arbitrum CCTP and relay fees leave less than the 1 USDC minimum bridge payout');
          }
          const network = perps.isTestnet ? 'testnet' : 'mainnet';
          const now = getNow();
          const suffix = Math.random().toString(36).slice(2, 8);
          const transferId = `perps-cctp-wd-${input.burnerIndex}-${now}-${suffix}`;
          const totalFeeUsd = new BigNumber(PERPS_WITHDRAW3_FEE_USD).plus(formatUnits(hop2FeeUnits, 6));
          const pendingRow: IPerpsTransfer = {
            id: transferId,
            accountId: input.accountPublicKey,
            burnerIndex: input.burnerIndex,
            burnerAddress: input.burnerAddress,
            direction: 'withdraw',
            rail: 'usdcx-cctp',
            status: 'pending',
            amountUsd: formatPerpsDecimal(gross),
            feeUsd: formatPerpsDecimal(totalFeeUsd),
            expectedNetUsd: formatPerpsDecimal(expectedNetUsd),
            createdAt: now,
            updatedAt: now
          };
          await transferStore.add(pendingRow);

          let withdrawStarted = false;
          try {
            throwIfAborted(signal);
            withdrawStarted = true;
            await deps.exchangeClient.withdraw3(
              network,
              input.accountPublicKey,
              input.burnerIndex,
              input.burnerAddress,
              input.burnerAddress,
              formatPerpsDecimal(gross),
              input.credential,
              signal
            );
          } catch (err) {
            if (!withdrawStarted || !isAmbiguousHyperliquidError(err)) {
              await markPerpsTransferFailedBestEffort(transferStore, transferId, err, getNow());
            }
            throw err;
          }

          const updatedAt = getNow();
          await transferStore.update(transferId, {
            status: 'submitted',
            updatedAt
          });
          return {
            transfer: {
              ...pendingRow,
              status: 'submitted',
              updatedAt
            }
          };
        },
        input.credential === undefined ? 90_000 : 15_000
      );
    },

    async pollTransferStatus(row, snapshot, opts?: PerpsFundingPollOptions) {
      const signal = opts?.signal;
      throwIfAborted(signal);
      if (row.restoredFromBackup === true || row.status === 'restored') {
        if (!isValidRelayJobId(row.externalId)) {
          return { status: 'restored' };
        }
        return pollRelayJobReadOnly(row.externalId, snapshot, 'restored', signal);
      }
      const isRefund = row.direction === 'deposit' && row.errorMessage === CLOSE_ONLY_REFUND_NOTE;
      const successStatus = isRefund ? 'refunded' : 'completed';
      if (isValidRelayJobId(row.externalId)) {
        try {
          const recovered = await pollRelayJobReadOnly(
            row.externalId,
            snapshot,
            'settling',
            signal,
            successStatus,
            isRefund
          );
          if (recovered.status !== 'failed') {
            return recovered;
          }
          const { cctp, relay, relayChain } = assertValidPerpsCctpConfig(snapshot);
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
    }
  };
}
