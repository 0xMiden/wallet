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
import type { IPredictionsTransfer } from 'lib/miden/db/types';
import {
  CIRCLE_ARBITRUM_SEPOLIA_USDC,
  HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2
} from 'lib/perps/funding/usdcx-cctp-arbitrum-adapter';
import { throwIfAborted, withLinkedSignal, withPerpsMutex } from 'lib/perps/lock';
import {
  PREDICTIONS_DUST_EXPOSURE_USD,
  PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD,
  PREDICTIONS_WITHDRAW3_FEE_USD
} from 'lib/predictions/config';
import { formatPredictionsDecimal } from 'lib/predictions/precision';
import type { PredictionsSignerPort } from 'lib/predictions/signing';
import type { PredictionVenueClient } from 'lib/predictions/venue';
import { predictionsTradeAvailability } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { RelayChainConfig, RelayConfig } from 'lib/remote-config/schema';
import { selectPredictionsConfig, selectPredictionsRelayConfig } from 'lib/remote-config/values';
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

import {
  buildDexiePredictionsTransferStore,
  isAmbiguousHyperliquidError,
  markPredictionsTransferFailedBestEffort,
  sumAvailableFundingUsd,
  type PredictionsFundingAdapter,
  type PredictionsFundingDepositInput,
  type PredictionsFundingPollOptions,
  type PredictionsFundingPollResult,
  type PredictionsFundingWithdrawInput,
  type PredictionsTransferStore
} from './adapter';

export const PREDICTIONS_CCTP_MIN_DEPOSIT_USD = 2;
export const PREDICTIONS_CCTP_MIN_WITHDRAW_USD = 2.5;

const ARBITRUM_CIRCLE_DOMAIN = 3;
const CCTP_FORWARD_MAX_FEE_UNITS = 300_000n;
const MIN_CCTP_BURN_UNITS = 1_000_000n;
const DEFAULT_RELAY_DEADLINE_SEC = 10 * 60;
const RELAY_JOB_ID_REGEX = /^0x[0-9a-fA-F]{64}$/;
const CLOSE_ONLY_REFUND_NOTE = 'Returning Arbitrum USDC to Miden (Close-Only mode)';
const PENDING_LEDGER_LOOKBACK_MS = 5_000;
const PENDING_LEDGER_NEGATIVE_FAIL_MS = 120_000;
const PENDING_UNCONFIRMED_TTL_MS = 600_000;
const HOP3_SWEEP_TIMEOUT_MS = 30 * 60_000;

function isValidRelayJobId(value: string | undefined): value is Hex {
  return typeof value === 'string' && RELAY_JOB_ID_REGEX.test(value);
}

export interface UsdcxCctpPredictionsArbitrumAdapterDeps {
  venueClient: Pick<
    PredictionVenueClient,
    | 'fetchSpotClearinghouseState'
    | 'fetchClearinghouseState'
    | 'fetchUserNonFundingLedgerUpdates'
    | 'usdClassTransfer'
    | 'withdraw3'
  >;
  signer: PredictionsSignerPort;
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
  transferStore?: PredictionsTransferStore;
  getRemoteRecipientHex?: (accountPublicKey: string) => Hex;
  getNow?: () => number;
}

function assertValidPredictionsCctpConfig(snapshot: BridgeConfigSnapshot) {
  const predictions = selectPredictionsConfig(snapshot);
  const cctp = predictions?.funding?.cctp;
  const relay = selectPredictionsRelayConfig(snapshot);
  if (!predictions || !cctp || !relay) {
    throw new Error('Predictions Arbitrum CCTP funding is unavailable');
  }
  if (cctp.usdc.toLowerCase() === zeroAddress) {
    throw new Error('Predictions Arbitrum CCTP USDC address is unconfigured');
  }
  if (predictions.isTestnet && cctp.chainId === 421614) {
    if (cctp.usdc.toLowerCase() === CIRCLE_ARBITRUM_SEPOLIA_USDC.toLowerCase()) {
      throw new Error(
        `Arbitrum Sepolia Predictions CCTP requires Hyperliquid USDC2 (${HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2}), not Circle testnet USDC`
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
  return { predictions, cctp: normalizedCctp, relay, relayChain };
}

function resolveRemoteRecipient(accountPublicKey: string): Hex {
  if (/^0x[0-9a-fA-F]{30}$/.test(accountPublicKey)) {
    return midenAccountHexToXReserveRecipient(accountPublicKey);
  }
  return usdcxRemoteRecipientFor(accountPublicKey);
}

function resolveArbitrumWithdrawExecutorSource(
  snapshot: BridgeConfigSnapshot,
  cctp: ReturnType<typeof assertValidPredictionsCctpConfig>['cctp']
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

export function buildUsdcxCctpPredictionsArbitrumAdapter(
  deps: UsdcxCctpPredictionsArbitrumAdapterDeps
): PredictionsFundingAdapter {
  const estimateBurnFee = deps.estimateBurnFee ?? estimateUsdcxBurnFeeReserve;
  const initiateBurn = deps.initiateBurn ?? initiateUsdcxBurn;
  const getUsdcxFaucetId = deps.getUsdcxFaucetId ?? requireUsdcxFaucetId;
  const transferStore = deps.transferStore ?? buildDexiePredictionsTransferStore();
  const getRemoteRecipient = deps.getRemoteRecipientHex ?? resolveRemoteRecipient;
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
    return deps.signer.predictionsSignBurnerEvmOp(accountId, burnerIndex, req);
  };
  const readRelayJob = (query: Parameters<typeof fetchRelayJob>[0], relay: RelayConfig, signal?: AbortSignal) => {
    throwIfAborted(signal);
    return deps.fetchRelayJobFn
      ? deps.fetchRelayJobFn(query, relay, signal)
      : fetchRelayJob(query, { baseUrl: relay.baseUrl, signal });
  };

  async function pollRelayJobReadOnly(
    externalId: Hex,
    row: IPredictionsTransfer,
    snapshot: BridgeConfigSnapshot,
    pendingStatus: 'settling' | 'restored',
    signal?: AbortSignal
  ): Promise<PredictionsFundingPollResult> {
    const { cctp, relay } = assertValidPredictionsCctpConfig(snapshot);
    const job = await readRelayJob({ id: externalId, chainId: cctp.chainId }, relay, signal);
    throwIfAborted(signal);
    if (job.state === 'pending') {
      return { status: pendingStatus, externalId: job.id, txHash: job.txHash };
    }
    if (job.state !== 'succeeded') {
      return { status: 'failed', clearSubstage: true, externalId: job.id, txHash: job.txHash };
    }
    const isCloseOnlyRefund = row.direction === 'deposit' && row.errorMessage === CLOSE_ONLY_REFUND_NOTE;
    if (isCloseOnlyRefund) {
      return { status: 'refunded', clearSubstage: true, externalId: job.id, txHash: job.txHash };
    }
    if (row.direction === 'deposit' && pendingStatus === 'settling') {
      // Hop 2 -> Hop 3 transition: sweep newly bridged HyperCore Perp margin into Spot.
      return {
        status: 'settling',
        substage: 'awaiting-hypercore-sweep',
        sweepPendingSince: getNow(),
        externalId: job.id,
        txHash: job.txHash
      };
    }
    return { status: 'completed', clearSubstage: true, externalId: job.id, txHash: job.txHash };
  }

  async function runHop3HyperCoreSweep(
    row: IPredictionsTransfer,
    snapshot: BridgeConfigSnapshot,
    opts?: PredictionsFundingPollOptions
  ): Promise<PredictionsFundingPollResult> {
    const { predictions } = assertValidPredictionsCctpConfig(snapshot);
    const network = predictions.isTestnet ? 'testnet' : 'mainnet';
    const burnerAddr = row.burnerAddress.toLowerCase() as Address;
    const sweepSince = row.sweepPendingSince ?? row.updatedAt ?? row.createdAt;
    const outerSignal = opts?.signal;
    throwIfAborted(outerSignal);

    return withPerpsMutex(
      `predictions-relay:${burnerAddr}`,
      relayLockSignal =>
        withLinkedSignal(outerSignal, relayLockSignal, relaySignal =>
          withPerpsMutex(
            `predictions-spot:${burnerAddr}`,
            spotLockSignal =>
              withLinkedSignal(relaySignal, spotLockSignal, async signal => {
                throwIfAborted(signal);
                const ch = await deps.venueClient.fetchClearinghouseState(burnerAddr, signal);
                const perpWithdrawable = BigNumber.max(0, new BigNumber(ch.withdrawable ?? '0'));

                if (perpWithdrawable.gt(PREDICTIONS_DUST_EXPOSURE_USD)) {
                  if (opts?.closeOnly === true) {
                    // Close-Only exits withdraw via withdraw3 straight from Clearinghouse margin.
                    return { status: 'completed', clearSubstage: true };
                  }
                  await deps.venueClient.usdClassTransfer(
                    network,
                    row.accountId,
                    row.burnerIndex,
                    burnerAddr,
                    formatPredictionsDecimal(perpWithdrawable),
                    false,
                    signal
                  );
                  return { status: 'completed', clearSubstage: true };
                }

                const updates = await deps.venueClient.fetchUserNonFundingLedgerUpdates(
                  burnerAddr,
                  Math.max(0, sweepSince - PENDING_LEDGER_LOOKBACK_MS),
                  undefined,
                  signal
                );
                throwIfAborted(signal);
                const alreadySwept = updates.some(
                  entry =>
                    entry.delta?.type === 'usdClassTransfer' &&
                    entry.delta.toPerp === false &&
                    entry.time >= sweepSince - PENDING_LEDGER_LOOKBACK_MS
                );
                if (alreadySwept) {
                  return { status: 'completed', clearSubstage: true };
                }

                if (getNow() - sweepSince >= HOP3_SWEEP_TIMEOUT_MS) {
                  return {
                    status: 'failed',
                    clearSubstage: true,
                    errorMessage: 'HyperCore Spot sweep timed out after 30 minutes'
                  };
                }

                return {
                  status: 'settling',
                  substage: 'awaiting-hypercore-sweep',
                  sweepPendingSince: sweepSince
                };
              }),
            90_000
          )
        ),
      90_000
    );
  }

  async function relayArbitrumBatchUnlocked(
    row: IPredictionsTransfer,
    snapshot: BridgeConfigSnapshot,
    mode: 'deposit' | 'withdraw',
    closeOnlyRefund: boolean,
    signal: AbortSignal
  ): Promise<PredictionsFundingPollResult> {
    const { cctp, relay, relayChain } = assertValidPredictionsCctpConfig(snapshot);
    if (closeOnlyRefund && !resolveArbitrumWithdrawExecutorSource(snapshot, cctp)) {
      return { status: 'failed', errorMessage: 'Missing Arbitrum xReserve executor config for withdrawal' };
    }
    const burnerAddr = row.burnerAddress.toLowerCase() as Address;
    const siblings = (await transferStore.listNonTerminalByBurner?.(row.accountId, burnerAddr)) ?? [];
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
          formatPredictionsDecimal(
            (row.expectedNetUsd !== undefined
              ? BigNumber.max(0, new BigNumber(row.expectedNetUsd))
              : BigNumber.max(0, new BigNumber(row.amountUsd).minus(PREDICTIONS_WITHDRAW3_FEE_USD))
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
          const minLedgerTime = row.createdAt - PENDING_LEDGER_LOOKBACK_MS;
          try {
            const updates = await deps.venueClient.fetchUserNonFundingLedgerUpdates(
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
          if (ageMs >= PENDING_UNCONFIRMED_TTL_MS) {
            return { status: 'failed', errorMessage: 'Pending withdrawal timed out without Arbitrum settlement' };
          }
        } else if (!row.midenTxId && ageMs >= PENDING_UNCONFIRMED_TTL_MS) {
          return { status: 'failed', errorMessage: 'Pending deposit timed out without Miden burn submission' };
        }
      }
      return { status: row.status };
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
        return { status: 'failed', errorMessage: 'Arrived USDC balance cannot cover CCTP and relay fees' };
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
        return { status: 'failed', errorMessage: 'Arrived USDC balance is insufficient to cover CCTP fees' };
      }
      const clampedBurn = availableUnits - current.feeTotalAmount;
      if (clampedBurn < MIN_CCTP_BURN_UNITS) {
        return { status: 'failed', errorMessage: 'Arrived USDC balance is below the 1 USDC minimum after CCTP fees' };
      }
      burnAmount = clampedBurn;
      current = await burnBaseCalls(burnAmount);
      if (burnAmount + current.feeTotalAmount > availableUnits) {
        return { status: 'failed', errorMessage: 'Arrived USDC balance cannot cover CCTP fees' };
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
        return { status: 'refunded', externalId: job.id, txHash: job.txHash };
      }
      if (mode === 'deposit') {
        return {
          status: 'settling',
          substage: 'awaiting-hypercore-sweep',
          sweepPendingSince: getNow(),
          externalId: job.id,
          txHash: job.txHash
        };
      }
      return { status: 'completed', externalId: job.id, txHash: job.txHash };
    }
    return {
      status: job.state === 'pending' ? 'settling' : 'failed',
      externalId: job.id,
      txHash: job.txHash,
      ...(closeOnlyRefund && job.state === 'pending' ? { errorMessage: CLOSE_ONLY_REFUND_NOTE } : {})
    };
  }

  function relayArbitrumBatch(
    row: IPredictionsTransfer,
    snapshot: BridgeConfigSnapshot,
    mode: 'deposit' | 'withdraw',
    closeOnlyRefund: boolean,
    outerSignal?: AbortSignal
  ): Promise<PredictionsFundingPollResult> {
    throwIfAborted(outerSignal);
    return withPerpsMutex(
      `predictions-relay:${row.burnerAddress.toLowerCase()}`,
      innerSignal =>
        withLinkedSignal(outerSignal, innerSignal, signal =>
          relayArbitrumBatchUnlocked(row, snapshot, mode, closeOnlyRefund, signal)
        ),
      90_000
    );
  }

  return {
    rail: 'usdcx-cctp',

    isAvailable(snapshot, direction) {
      try {
        assertValidPredictionsCctpConfig(snapshot);
        if (direction === 'deposit') {
          return predictionsTradeAvailability(snapshot).state === 'available';
        }
        return true;
      } catch {
        return false;
      }
    },

    getMinWithdrawUsd: () => PREDICTIONS_CCTP_MIN_WITHDRAW_USD,

    async quoteDeposit(input: PredictionsFundingDepositInput) {
      const { cctp } = assertValidPredictionsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PREDICTIONS_CCTP_MIN_DEPOSIT_USD)) {
        throw new RangeError(`Minimum Arbitrum deposit is $${PREDICTIONS_CCTP_MIN_DEPOSIT_USD}`);
      }
      const feeEst = await estimateBurnFee(input.accountPublicKey, cctp.chainId);
      if (feeEst.outcome === 'failed') {
        throw new Error(`Unable to estimate Miden USDCx burn fee: ${feeEst.failure ?? 'unknown'}`);
      }
      const relayFeeUsd = new BigNumber('0.025');
      const activationFee = input.burnerActivated ? 0 : PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD;
      const net = BigNumber.max(0, gross.minus(relayFeeUsd).minus(activationFee));
      return {
        rail: 'usdcx-cctp',
        direction: 'deposit',
        inputAmountUsd: formatPredictionsDecimal(gross),
        feeUsd: formatPredictionsDecimal(relayFeeUsd),
        activationFeeUsd: formatPredictionsDecimal(activationFee),
        estimatedNetUsd: formatPredictionsDecimal(net),
        estimatedSeconds: 90
      };
    },

    async executeDeposit(input: PredictionsFundingDepositInput) {
      const { cctp } = assertValidPredictionsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PREDICTIONS_CCTP_MIN_DEPOSIT_USD)) {
        throw new RangeError(`Minimum Arbitrum deposit is $${PREDICTIONS_CCTP_MIN_DEPOSIT_USD}`);
      }
      const lockTimeoutMs = input.credential === undefined ? 90_000 : 15_000;
      return withPerpsMutex(
        `predictions-relay:${input.burnerAddress.toLowerCase()}`,
        async signal => {
          const active =
            (await transferStore.listNonTerminalByBurner?.(input.accountPublicKey, input.burnerAddress)) ?? [];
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
          const activationFee = input.burnerActivated ? 0 : PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD;
          const suffix = Math.random().toString(36).slice(2, 8);
          const transferId = `pred-cctp-dep-${input.burnerIndex}-${now}-${suffix}`;
          const pendingRow: IPredictionsTransfer = {
            id: transferId,
            accountId: input.accountPublicKey,
            burnerIndex: input.burnerIndex,
            burnerAddress: input.burnerAddress,
            direction: 'deposit',
            rail: 'usdcx-cctp',
            status: 'pending',
            amountUsd: formatPredictionsDecimal(input.amountUsd),
            feeUsd: '0.025',
            expectedNetUsd: formatPredictionsDecimal(
              BigNumber.max(0, new BigNumber(input.amountUsd).minus(0.025).minus(activationFee))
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
              }
            });
          } catch (err) {
            await markPredictionsTransferFailedBestEffort(transferStore, transferId, err, getNow());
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
        },
        lockTimeoutMs
      );
    },

    async quoteWithdraw(input: PredictionsFundingWithdrawInput) {
      assertValidPredictionsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PREDICTIONS_CCTP_MIN_WITHDRAW_USD)) {
        throw new RangeError(`Minimum Arbitrum withdrawal is $${PREDICTIONS_CCTP_MIN_WITHDRAW_USD}`);
      }
      const fee = new BigNumber(PREDICTIONS_WITHDRAW3_FEE_USD).plus('0.025');
      return {
        rail: 'usdcx-cctp',
        direction: 'withdraw',
        inputAmountUsd: formatPredictionsDecimal(gross),
        feeUsd: formatPredictionsDecimal(fee),
        activationFeeUsd: '0',
        estimatedNetUsd: formatPredictionsDecimal(BigNumber.max(0, gross.minus(fee))),
        estimatedSeconds: 180
      };
    },

    async executeWithdraw(input: PredictionsFundingWithdrawInput) {
      const { predictions } = assertValidPredictionsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PREDICTIONS_CCTP_MIN_WITHDRAW_USD)) {
        throw new RangeError(`Minimum Arbitrum withdrawal is $${PREDICTIONS_CCTP_MIN_WITHDRAW_USD}`);
      }
      const lockTimeoutMs = input.credential === undefined ? 90_000 : 15_000;
      const burnerKey = input.burnerAddress.toLowerCase();

      return withPerpsMutex(
        `predictions-relay:${burnerKey}`,
        async outerSignal => {
          const active =
            (await transferStore.listNonTerminalByBurner?.(input.accountPublicKey, input.burnerAddress)) ?? [];
          if (active.length > 0) {
            throw new Error('Another Arbitrum CCTP transfer is already active on this burner; wait for it to finish');
          }
          return withPerpsMutex(
            `predictions-spot:${burnerKey}`,
            innerSignal =>
              withLinkedSignal(outerSignal, innerSignal, async signal => {
                throwIfAborted(signal);
                const { perpWithdrawable, totalAvailable } = await sumAvailableFundingUsd(
                  deps.venueClient,
                  input.burnerAddress,
                  signal
                );
                if (totalAvailable.lt(gross)) {
                  throw new Error('Insufficient HyperCore USDC balance for Predictions Arbitrum withdrawal');
                }

                const network = predictions.isTestnet ? 'testnet' : 'mainnet';
                const now = getNow();
                const suffix = Math.random().toString(36).slice(2, 8);
                const transferId = `pred-cctp-wd-${input.burnerIndex}-${now}-${suffix}`;
                const pendingRow: IPredictionsTransfer = {
                  id: transferId,
                  accountId: input.accountPublicKey,
                  burnerIndex: input.burnerIndex,
                  burnerAddress: input.burnerAddress,
                  direction: 'withdraw',
                  rail: 'usdcx-cctp',
                  status: 'pending',
                  amountUsd: formatPredictionsDecimal(gross),
                  feeUsd: formatPredictionsDecimal(PREDICTIONS_WITHDRAW3_FEE_USD),
                  expectedNetUsd: formatPredictionsDecimal(
                    BigNumber.max(0, gross.minus(PREDICTIONS_WITHDRAW3_FEE_USD))
                  ),
                  createdAt: now,
                  updatedAt: now
                };
                await transferStore.add(pendingRow);

                const perpDeficit = BigNumber.max(0, gross.minus(perpWithdrawable));
                let movedDeficit = false;
                let withdrawStarted = false;
                try {
                  if (perpDeficit.gt(0)) {
                    throwIfAborted(signal);
                    await deps.venueClient.usdClassTransfer(
                      network,
                      input.accountPublicKey,
                      input.burnerIndex,
                      input.burnerAddress,
                      formatPredictionsDecimal(perpDeficit),
                      true,
                      signal
                    );
                    movedDeficit = true;
                  }

                  throwIfAborted(signal);
                  withdrawStarted = true;
                  await deps.venueClient.withdraw3(
                    network,
                    input.accountPublicKey,
                    input.burnerIndex,
                    input.burnerAddress,
                    formatPredictionsDecimal(gross),
                    input.credential,
                    signal
                  );
                } catch (err) {
                  const definiteFailure = !withdrawStarted || !isAmbiguousHyperliquidError(err);
                  if (definiteFailure) {
                    if (movedDeficit) {
                      try {
                        // Use a fresh unlinked signal on rollback so pre-existing abort does not leave funds stranded in Perp.
                        await deps.venueClient.usdClassTransfer(
                          network,
                          input.accountPublicKey,
                          input.burnerIndex,
                          input.burnerAddress,
                          formatPredictionsDecimal(perpDeficit),
                          false,
                          undefined
                        );
                      } catch {
                        // Preserve original withdraw failure if Close-Only / network blocks rollback.
                      }
                    }
                    await markPredictionsTransferFailedBestEffort(transferStore, transferId, err, getNow());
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
              }),
            lockTimeoutMs
          );
        },
        lockTimeoutMs
      );
    },

    async pollTransferStatus(row, snapshot, opts?: PredictionsFundingPollOptions) {
      const signal = opts?.signal;
      throwIfAborted(signal);
      if (row.restoredFromBackup === true || row.status === 'restored') {
        if (!isValidRelayJobId(row.externalId)) {
          return { status: 'restored' };
        }
        return pollRelayJobReadOnly(row.externalId, row, snapshot, 'restored', signal);
      }
      if (row.status === 'settling' && row.substage === 'awaiting-hypercore-sweep') {
        // Hop 3: relay succeeded earlier; skip pollRelayJobReadOnly completely and finalize Spot sweep.
        return runHop3HyperCoreSweep(row, snapshot, opts);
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
