import BigNumber from 'bignumber.js';
import {
  encodeAbiParameters,
  encodeFunctionData,
  formatUnits,
  padHex,
  parseUnits,
  zeroAddress,
  type Address,
  type Hex
} from 'viem';
import { arbitrum, arbitrumSepolia, mainnet, sepolia } from 'viem/chains';

import { batchNonceOf, buildFeeCall, type BatchCall } from 'lib/evm-relay/batch';
import { fetchRelayAccount, fetchRelayJob, fetchRelayQuote, submitRelay } from 'lib/evm-relay/client';
import type { RelayAuthorization } from 'lib/evm-relay/types';
import { throwIfAborted, withLinkedSignal, withPerpsMutex } from 'lib/perps/lock';
import type { PerpsNonFundingLedgerUpdate } from 'lib/perps/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsCctpFundingConfig, RelayChainConfig, RelayConfig } from 'lib/remote-config/schema';
import type { RelaySignRequest } from 'lib/shared/types';
import { initiateUsdcxBurn } from 'lib/usdcx/burn';
import { estimateUsdcxBurnFeeReserve } from 'lib/usdcx/burn-fee';
import { fetchCctpBurnQuote } from 'lib/usdcx/cctp';
import type { UsdcxExecutorSource } from 'lib/usdcx/constant';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import { buildDepositForBurnWithHookAndFeesArgs, buildExecutorBurnIntent, encodeHookFrame } from 'lib/usdcx/executor';
import { ERC20_APPROVE_ABI, TOKEN_MESSENGER_WITH_FEES_ABI } from 'lib/usdcx/protocol';
import { midenAccountHexToXReserveRecipient } from 'lib/usdcx/recipient';
import { requireUsdcxFaucetId } from 'lib/usdcx/withdrawal';

export const HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2_CORE: Address = '0x1baAbB04529D43a73232B713C0FE471f7c7334d5';
export const CIRCLE_ARBITRUM_SEPOLIA_USDC_CORE: Address = '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d';

const ARBITRUM_CIRCLE_DOMAIN = 3;
const CCTP_FORWARD_MAX_FEE_UNITS = 300_000n;
const MIN_CCTP_BURN_UNITS = 1_000_000n;
const DEFAULT_RELAY_DEADLINE_SEC = 10 * 60;
const RELAY_JOB_ID_REGEX = /^0x[0-9a-fA-F]{64}$/;
export const CCTP_CLOSE_ONLY_REFUND_NOTE = 'Returning Arbitrum USDC to Miden (Close-Only mode)';
const PENDING_LEDGER_LOOKBACK_MS = 5_000;
const PENDING_LEDGER_NEGATIVE_FAIL_MS = 120_000;
const PENDING_UNCONFIRMED_TTL_MS = 600_000;

export function isValidRelayJobId(value: string | undefined): value is Hex {
  return typeof value === 'string' && RELAY_JOB_ID_REGEX.test(value);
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
  return usdcxRemoteRecipientFor(accountPublicKey);
}

function resolveArbitrumWithdrawExecutorSource(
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
  ) => Promise<{ op: 'authorization'; authorization: RelayAuthorization } | { op: 'batch'; signature: Hex }>;
  fetchUserNonFundingLedgerUpdates?: (
    user: Address,
    startTime: number,
    endTime?: number,
    signal?: AbortSignal
  ) => Promise<PerpsNonFundingLedgerUpdate[]>;
  transferStore: {
    listNonTerminalByBurner?: (accountId: string, burnerAddress: string) => Promise<TRow[]>;
    add: (row: TRow) => Promise<void>;
    update: (id: string, patch: Partial<TRow>) => Promise<void>;
  };
  markFailedBestEffort: (id: string, err: unknown, updatedAt: number) => Promise<void>;
  executeWithdrawCustom: (input: {
    snapshot: BridgeConfigSnapshot;
    accountPublicKey: string;
    burnerIndex: number;
    burnerAddress: Address;
    amountUsd: string;
    slippageBps: number;
    credential?: string;
  }) => Promise<{ transfer: TRow }>;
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
    return deps.signBurnerOp(accountId, burnerIndex, req);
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

  async function pollRelayJobReadOnly(
    externalId: Hex,
    row: TRow,
    snapshot: BridgeConfigSnapshot,
    pendingStatus: 'settling' | 'restored',
    signal?: AbortSignal
  ): Promise<TPoll> {
    const { cctp, relay } = deps.assertValidConfig(snapshot);
    const job = await readRelayJob({ id: externalId, chainId: cctp.chainId }, relay, signal);
    throwIfAborted(signal);
    if (job.state === 'pending') {
      return { status: pendingStatus, externalId: job.id, txHash: job.txHash } as TPoll;
    }
    if (job.state !== 'succeeded') {
      return withClearSubstage({
        status: 'failed',
        externalId: job.id,
        txHash: job.txHash
      });
    }
    const isCloseOnlyRefund = row.direction === 'deposit' && row.errorMessage === CCTP_CLOSE_ONLY_REFUND_NOTE;
    if (isCloseOnlyRefund) {
      return withClearSubstage({
        status: 'refunded',
        externalId: job.id,
        txHash: job.txHash
      });
    }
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
    const siblings = (await deps.transferStore.listNonTerminalByBurner?.(row.accountId, burnerAddr)) ?? [];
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
    const minArrivalUnits = isWithdrawRow
      ? requestedUnits
      : requestedUnits > CCTP_FORWARD_MAX_FEE_UNITS + MIN_CCTP_BURN_UNITS
        ? requestedUnits - CCTP_FORWARD_MAX_FEE_UNITS
        : MIN_CCTP_BURN_UNITS;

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
      }
      return { status: row.status } as TPoll;
    }

    const irisUrl = snapshot.config?.['bridge-providers'].usdcx.irisUrl ?? 'https://iris-api.circle.com';
    const burnBaseCalls = async (
      burnAmount: bigint
    ): Promise<{ approveCall: BatchCall; burnCall: BatchCall; feeTotalAmount: bigint }> => {
      if (mode === 'deposit') {
        const forwarderBytes32 = padHex(cctp.cctpForwarder.toLowerCase() as Address, { size: 32 }).toLowerCase() as Hex;
        const hookData = encodeHookFrame('hypercore-deposit', encodeAbiParameters([{ type: 'address' }], [burnerAddr]));
        const quote = await fetchCctp({
          sourceDomain: ARBITRUM_CIRCLE_DOMAIN,
          destinationDomain: cctp.hyperEvmDomain,
          baseUrl: irisUrl,
          amount: burnAmount,
          feeToken: cctp.usdc,
          destinationCaller: forwarderBytes32,
          hookData
        });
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

      const source = resolveArbitrumWithdrawExecutorSource(snapshot, cctp);
      if (!source) throw new Error('Missing Arbitrum xReserve executor config for withdrawal');
      const remoteRecipient = getRemoteRecipient(row.accountId);
      const intent = buildExecutorBurnIntent(formatUnits(burnAmount, 6), source, remoteRecipient, burnerAddr);
      const quote = await fetchCctp({
        sourceDomain: source.domain,
        destinationDomain: source.target.domain,
        baseUrl: source.irisApi,
        amount: intent.value,
        feeToken: cctp.usdc,
        destinationCaller: intent.destinationCaller,
        hookData: intent.hookData
      });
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
      deps.relayMutexTimeoutMs
    );
  }

  return {
    rail: 'usdcx-cctp' as const,

    isAvailable(snapshot: BridgeConfigSnapshot, direction: 'deposit' | 'withdraw') {
      try {
        deps.assertValidConfig(snapshot);
        if (direction === 'deposit') {
          return deps.isDepositAvailable(snapshot);
        }
        return true;
      } catch {
        return false;
      }
    },

    getMinWithdrawUsd: () => deps.minWithdrawUsd,

    async quoteDeposit(input: {
      snapshot: BridgeConfigSnapshot;
      accountPublicKey: string;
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
      const relayFeeUsd = new BigNumber('0.025');
      const activationFee = input.burnerActivated ? 0 : deps.activationFeeUsd;
      const net = BigNumber.max(0, gross.minus(relayFeeUsd).minus(activationFee));
      return {
        rail: 'usdcx-cctp' as const,
        direction: 'deposit' as const,
        inputAmountUsd: deps.formatDecimal(gross),
        feeUsd: deps.formatDecimal(relayFeeUsd),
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
    }) {
      const { cctp } = deps.assertValidConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(deps.minDepositUsd)) {
        throw new RangeError(`Minimum Arbitrum deposit is $${deps.minDepositUsd}`);
      }
      return withPerpsMutex(
        `${deps.relayMutexPrefix}:${input.burnerAddress.toLowerCase()}`,
        async signal => {
          const active =
            (await deps.transferStore.listNonTerminalByBurner?.(input.accountPublicKey, input.burnerAddress)) ?? [];
          if (active.length > 0) {
            throw new Error('Another Arbitrum CCTP transfer is already active on this burner; wait for it to finish');
          }
          const feeEst = await estimateBurnFee(input.accountPublicKey, cctp.chainId);
          if (feeEst.outcome !== 'measured') {
            throw new Error('Miden USDCx burn fee reserve unavailable');
          }
          throwIfAborted(signal);
          const faucetId = getUsdcxFaucetId();
          const amountBase = parseUnits(input.amountUsd, 6);
          const now = getNow();
          const activationFee = input.burnerActivated ? 0 : deps.activationFeeUsd;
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
            feeUsd: '0.025',
            expectedNetUsd: deps.formatDecimal(
              BigNumber.max(0, new BigNumber(input.amountUsd).minus(0.025).minus(activationFee))
            ),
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
    },

    async quoteWithdraw(input: { snapshot: BridgeConfigSnapshot; amountUsd: string }) {
      deps.assertValidConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(deps.minWithdrawUsd)) {
        throw new RangeError(`Minimum Arbitrum withdrawal is $${deps.minWithdrawUsd}`);
      }
      const fee = new BigNumber(deps.withdraw3FeeUsd).plus('0.025');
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

    executeWithdraw: deps.executeWithdrawCustom,

    async pollTransferStatus(
      row: TRow,
      snapshot: BridgeConfigSnapshot,
      opts?: { closeOnly?: boolean; signal?: AbortSignal }
    ) {
      const signal = opts?.signal;
      throwIfAborted(signal);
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
      if (row.status === 'settling' && isValidRelayJobId(row.externalId)) {
        return pollRelayJobReadOnly(row.externalId, row, snapshot, 'settling', signal);
      }
      const closeOnlyRefund = opts?.closeOnly === true && row.direction === 'deposit';
      const mode = closeOnlyRefund ? 'withdraw' : row.direction;
      return relayArbitrumBatch(row, snapshot, mode, closeOnlyRefund, signal);
    }
  };
}
