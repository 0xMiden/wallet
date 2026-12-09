import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import type { IPerpsTransfer } from 'lib/miden/db/types';
import { fetchOneClickStatus, OneClickHttpError, requestOneClickQuote } from 'lib/one-click/client';
import { getPerpsNearIntentsConfig } from 'lib/one-click/config';
import { NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS } from 'lib/one-click/expiry';
import { initiateOneClickMidenDeposit } from 'lib/one-click/tracking';
import type { OneClickAsset, OneClickStatusResponse } from 'lib/one-click/types';
import { PERPS_HYPERCORE_ACTIVATION_FEE_USD, PERPS_WITHDRAW3_MIN_USD } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { throwIfAborted, withPerpsMutex } from 'lib/perps/lock';
import { formatPerpsDecimal } from 'lib/perps/precision';
import type { PerpsNonFundingLedgerUpdate } from 'lib/perps/types';
import type { PerpsNearIntentsFundingConfig } from 'lib/remote-config/schema';

import {
  buildDexiePerpsTransferStore,
  isAmbiguousHyperliquidError,
  markPerpsTransferFailedBestEffort,
  wakePerpsMidenTransactionProcessor,
  type PerpsFundingAdapter,
  type PerpsFundingDepositInput,
  type PerpsFundingPollResult,
  type PerpsFundingWithdrawInput,
  type PerpsTransferStore
} from './adapter';

function pickPerpsNearPair(cfg: PerpsNearIntentsFundingConfig): {
  midenAsset: OneClickAsset;
  hyperAsset: OneClickAsset;
} {
  const m = cfg.midenAssets[0];
  const chain = cfg.chains[0];
  const token = chain?.tokens[0];
  if (!m || !chain || !token) {
    throw new Error('Perps NEAR Intents config is missing Miden or HyperCore USDC pair');
  }
  return {
    midenAsset: {
      assetId: m.assetId,
      blockchain: 'miden',
      symbol: 'USDCx',
      decimals: m.decimals,
      faucetId: m.faucetId
    },
    hyperAsset: {
      assetId: token.assetId,
      blockchain: chain.id,
      symbol: token.symbol,
      decimals: token.decimals,
      ...(token.contractAddress ? { contractAddress: token.contractAddress } : {})
    }
  };
}

function toBaseUnits(amountUsd: string, decimals: number): string {
  const scaled = new BigNumber(amountUsd).times(new BigNumber(10).pow(decimals));
  if (!scaled.isFinite() || scaled.lte(0)) {
    throw new RangeError(`Invalid USD amount: ${amountUsd}`);
  }
  return scaled.integerValue(BigNumber.ROUND_DOWN).toFixed(0);
}

const QUOTE_DEADLINE_WINDOW_MS = 10 * 60_000;
const PENDING_LEDGER_LOOKBACK_MS = 5_000;
const PENDING_LEDGER_NEGATIVE_FAIL_MS = 120_000;
const PENDING_UNCONFIRMED_TTL_MS = 600_000;
const SUBMITTED_UNARRIVED_TTL_MS = 3_600_000;

function parseDeadlineMs(value: number | string | undefined): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function resolveQuoteDeadlineMs(candidates: readonly (number | string | undefined)[], fallbackMs: number): number {
  const finite = candidates.map(parseDeadlineMs).filter((ms): ms is number => ms !== undefined);
  return finite.length > 0 ? Math.min(...finite) : fallbackMs;
}

function resolveRowQuoteDeadlineMs(row: IPerpsTransfer, statusRes?: OneClickStatusResponse): number {
  return resolveQuoteDeadlineMs(
    [row.quoteDeadline, statusRes?.quoteResponse?.quoteRequest?.deadline, statusRes?.quoteResponse?.quote?.deadline],
    row.createdAt + QUOTE_DEADLINE_WINDOW_MS
  );
}

function resolveWithdrawSpotSendAmount(amountUsd: string): { gross: BigNumber; spotSendAmount: BigNumber } {
  const gross = new BigNumber(amountUsd);
  const spotSendAmount = gross.minus(PERPS_HYPERCORE_ACTIVATION_FEE_USD);
  if (!gross.isFinite() || !spotSendAmount.isFinite() || spotSendAmount.lte(0)) {
    throw new RangeError(
      `Withdrawal amount ($${amountUsd}) must exceed HyperCore's $${PERPS_HYPERCORE_ACTIVATION_FEE_USD} activation reserve`
    );
  }
  return { gross, spotSendAmount };
}

function isMatchingSpotTransfer(
  entry: PerpsNonFundingLedgerUpdate,
  minLedgerTime: number,
  burnerAddr: string,
  depositAddress: string,
  amountUsd: string
): boolean {
  if (entry.delta?.type !== 'spotTransfer' || entry.time < minLedgerTime) {
    return false;
  }
  if (typeof entry.delta.token !== 'string' || entry.delta.token.toUpperCase().split(':')[0] !== 'USDC') {
    return false;
  }
  if (typeof entry.delta.amount !== 'string') {
    return false;
  }
  const amount = new BigNumber(entry.delta.amount).abs();
  const expectedGross = new BigNumber(amountUsd);
  const expectedAfterActivation = expectedGross.minus(PERPS_HYPERCORE_ACTIVATION_FEE_USD);
  const amountMatches =
    amount.eq(expectedGross) || (expectedAfterActivation.gt(0) && amount.eq(expectedAfterActivation));
  if (!amount.isFinite() || !amountMatches) {
    return false;
  }
  if (
    typeof entry.delta.destination !== 'string' ||
    entry.delta.destination.toLowerCase() !== depositAddress.toLowerCase()
  ) {
    return false;
  }
  if (
    entry.delta.user !== undefined &&
    (typeof entry.delta.user !== 'string' || entry.delta.user.toLowerCase() !== burnerAddr.toLowerCase())
  ) {
    return false;
  }
  return true;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

function mapOneClickStatusToPollResult(
  row: IPerpsTransfer,
  statusRes: OneClickStatusResponse,
  now: number
): PerpsFundingPollResult {
  const isRestored = row.restoredFromBackup === true || row.status === 'restored';
  const txHash = statusRes.swapDetails?.destinationChainTxHashes?.[0]?.hash;
  const refundReason = statusRes.swapDetails?.refundReason;
  const deadlineMs = resolveRowQuoteDeadlineMs(row, statusRes);
  const unconfirmedPendingTimedOut =
    !isRestored &&
    row.status === 'pending' &&
    (row.direction === 'withdraw' || !row.midenTxId) &&
    now - row.createdAt >= PENDING_UNCONFIRMED_TTL_MS;

  switch (statusRes.status) {
    case 'SUCCESS':
      return { status: 'completed', txHash, errorMessage: refundReason };
    case 'PROCESSING':
      return { status: 'settling', txHash, errorMessage: refundReason };
    case 'REFUNDED':
      return { status: 'refunded', txHash, errorMessage: refundReason };
    case 'FAILED':
      return { status: 'failed', txHash, errorMessage: refundReason ?? '1Click transfer failed' };
    case 'KNOWN_DEPOSIT_TX':
      if (
        now > deadlineMs + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS &&
        now - row.createdAt >= SUBMITTED_UNARRIVED_TTL_MS
      ) {
        return {
          status: 'failed',
          txHash,
          errorMessage: '1Click transfer stalled before processing past expiry'
        };
      }
      return { status: isRestored ? row.status : 'submitted', txHash, errorMessage: refundReason };
    case 'PENDING_DEPOSIT':
    case 'INCOMPLETE_DEPOSIT':
      if (unconfirmedPendingTimedOut) {
        return {
          status: 'failed',
          errorMessage:
            row.direction === 'withdraw'
              ? 'Pending withdrawal timed out without Hyperliquid confirmation'
              : 'Pending deposit timed out without Miden burn submission'
        };
      }
      if (now > deadlineMs + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS) {
        return {
          status: 'failed',
          txHash,
          errorMessage:
            statusRes.status === 'INCOMPLETE_DEPOSIT'
              ? '1Click deposit remained incomplete past quote deadline'
              : '1Click deposit quote expired before deposit was received'
        };
      }
      return { status: row.status, txHash, errorMessage: refundReason };
    default:
      if (
        now > deadlineMs + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS &&
        now - row.createdAt >= SUBMITTED_UNARRIVED_TTL_MS
      ) {
        return {
          status: 'failed',
          txHash,
          errorMessage: refundReason ?? '1Click transfer stalled with unrecognized status past expiry'
        };
      }
      return { status: row.status, txHash, errorMessage: refundReason };
  }
}

export interface NearIntentsPerpsAdapterDeps {
  getConfig?: typeof getPerpsNearIntentsConfig;
  requestQuote?: typeof requestOneClickQuote;
  fetchStatus?: typeof fetchOneClickStatus;
  initiateMidenDeposit?: typeof initiateOneClickMidenDeposit;
  exchangeClient: PerpsExchangeClient;
  infoClient: PerpsInfoClient;
  transferStore?: PerpsTransferStore;
  wakeTransactionProcessor?: () => void | Promise<void>;
  getNow?: () => number;
}

export function buildNearIntentsPerpsFundingAdapter(deps: NearIntentsPerpsAdapterDeps): PerpsFundingAdapter {
  const getConfig = deps.getConfig ?? getPerpsNearIntentsConfig;
  const requestQuote = deps.requestQuote ?? requestOneClickQuote;
  const fetchStatus = deps.fetchStatus ?? fetchOneClickStatus;
  const initiateMidenDeposit = deps.initiateMidenDeposit ?? initiateOneClickMidenDeposit;
  const transferStore = deps.transferStore ?? buildDexiePerpsTransferStore();
  const wakeTransactionProcessor = deps.wakeTransactionProcessor ?? wakePerpsMidenTransactionProcessor;
  const getNow = deps.getNow ?? (() => Date.now());

  function requireConfig(input: { snapshot: PerpsFundingDepositInput['snapshot']; allowCloseOnly: boolean }) {
    const cfg = getConfig(input.snapshot, { allowCloseOnly: input.allowCloseOnly });
    if (!cfg) throw new Error('Perps NEAR Intents funding is unavailable');
    return cfg;
  }

  return {
    rail: 'near-intents',

    isAvailable(snapshot, direction) {
      return getConfig(snapshot, { allowCloseOnly: direction === 'withdraw' }) !== null;
    },

    getMinWithdrawUsd: () => PERPS_WITHDRAW3_MIN_USD,

    async quoteDeposit(input: PerpsFundingDepositInput) {
      const cfg = requireConfig({ snapshot: input.snapshot, allowCloseOnly: false });
      const { midenAsset, hyperAsset } = pickPerpsNearPair(cfg);
      const deadline = new Date(getNow() + 10 * 60_000).toISOString();
      const req = {
        amount: toBaseUnits(input.amountUsd, midenAsset.decimals),
        originAsset: midenAsset,
        destinationAsset: hyperAsset,
        refundTo: input.accountPublicKey,
        recipient: input.burnerAddress,
        deadline,
        slippageTolerance: input.slippageBps
      };
      const res = await requestQuote(cfg, req, true);
      const outUsd = new BigNumber(res.quote.amountOutFormatted);
      const activationFee = input.burnerActivated ? 0 : PERPS_HYPERCORE_ACTIVATION_FEE_USD;
      const inUsd = new BigNumber(input.amountUsd);
      const bridgeFee = BigNumber.max(0, inUsd.minus(outUsd));
      const net = BigNumber.max(0, outUsd.minus(activationFee));
      return {
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: formatPerpsDecimal(inUsd),
        feeUsd: formatPerpsDecimal(bridgeFee),
        activationFeeUsd: formatPerpsDecimal(activationFee),
        estimatedNetUsd: formatPerpsDecimal(net),
        estimatedSeconds: res.quote.timeEstimate ?? 15
      };
    },

    async executeDeposit(input: PerpsFundingDepositInput) {
      const cfg = requireConfig({ snapshot: input.snapshot, allowCloseOnly: false });
      const { midenAsset, hyperAsset } = pickPerpsNearPair(cfg);
      const requestDeadlineMs = getNow() + QUOTE_DEADLINE_WINDOW_MS;
      const deadline = new Date(requestDeadlineMs).toISOString();
      const request = {
        amount: toBaseUnits(input.amountUsd, midenAsset.decimals),
        originAsset: midenAsset,
        destinationAsset: hyperAsset,
        refundTo: input.accountPublicKey,
        recipient: input.burnerAddress,
        deadline,
        slippageTolerance: input.slippageBps
      };
      const quote = await requestQuote(cfg, request, false);
      const now = getNow();
      const quoteDeadline = resolveQuoteDeadlineMs(
        [quote.quoteRequest?.deadline, quote.quote?.deadline, requestDeadlineMs],
        requestDeadlineMs
      );
      const activationFee = input.burnerActivated ? 0 : PERPS_HYPERCORE_ACTIVATION_FEE_USD;
      const netUsd = BigNumber.max(0, new BigNumber(quote.quote.amountOutFormatted).minus(activationFee));
      const transferId = `perps-ni-dep-${quote.correlationId}`;
      const pendingRow: IPerpsTransfer = {
        id: transferId,
        accountId: input.accountPublicKey,
        burnerIndex: input.burnerIndex,
        burnerAddress: input.burnerAddress,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'pending',
        amountUsd: formatPerpsDecimal(input.amountUsd),
        feeUsd: formatPerpsDecimal(
          BigNumber.max(0, new BigNumber(input.amountUsd).minus(quote.quote.amountOutFormatted))
        ),
        expectedNetUsd: formatPerpsDecimal(netUsd),
        externalId: quote.correlationId,
        depositAddress: quote.quote.depositAddress,
        quoteDeadline,
        createdAt: now,
        updatedAt: now
      };
      await transferStore.add(pendingRow);

      let midenTxId: string;
      try {
        midenTxId = await initiateMidenDeposit(
          {
            request,
            quote,
            config: cfg,
            network: input.snapshot.network,
            accountId: input.accountPublicKey,
            accountAddress: input.accountPublicKey,
            originAsset: midenAsset,
            destinationAsset: hyperAsset,
            faucetId: midenAsset.faucetId!
          },
          undefined,
          true
        );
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
      try {
        await wakeTransactionProcessor();
      } catch (err) {
        console.warn('[perps] Failed to wake Miden transaction processor after NEAR Intents deposit:', err);
      }
      return {
        transfer: {
          ...pendingRow,
          status: 'submitted',
          midenTxId,
          updatedAt
        }
      };
    },

    async quoteWithdraw(input: PerpsFundingWithdrawInput) {
      const cfg = requireConfig({ snapshot: input.snapshot, allowCloseOnly: true });
      const { midenAsset, hyperAsset } = pickPerpsNearPair(cfg);
      const { gross, spotSendAmount } = resolveWithdrawSpotSendAmount(input.amountUsd);
      const deadline = new Date(getNow() + 10 * 60_000).toISOString();
      const req = {
        amount: toBaseUnits(formatPerpsDecimal(spotSendAmount), hyperAsset.decimals),
        originAsset: hyperAsset,
        destinationAsset: midenAsset,
        refundTo: input.burnerAddress,
        recipient: input.accountPublicKey,
        deadline,
        slippageTolerance: input.slippageBps
      };
      const res = await requestQuote(cfg, req, true);
      const outUsd = new BigNumber(res.quote.amountOutFormatted);
      return {
        rail: 'near-intents',
        direction: 'withdraw',
        inputAmountUsd: formatPerpsDecimal(gross),
        feeUsd: formatPerpsDecimal(BigNumber.max(0, gross.minus(outUsd))),
        activationFeeUsd: formatPerpsDecimal(PERPS_HYPERCORE_ACTIVATION_FEE_USD),
        estimatedNetUsd: formatPerpsDecimal(outUsd),
        estimatedSeconds: res.quote.timeEstimate ?? 20
      };
    },

    async executeWithdraw(input: PerpsFundingWithdrawInput) {
      const cfg = requireConfig({ snapshot: input.snapshot, allowCloseOnly: true });
      const { midenAsset, hyperAsset } = pickPerpsNearPair(cfg);
      const { spotSendAmount } = resolveWithdrawSpotSendAmount(input.amountUsd);
      const network = input.snapshot.config?.perps?.isTestnet ? 'testnet' : 'mainnet';
      const requestDeadlineMs = getNow() + QUOTE_DEADLINE_WINDOW_MS;
      const deadline = new Date(requestDeadlineMs).toISOString();
      const request = {
        amount: toBaseUnits(formatPerpsDecimal(spotSendAmount), hyperAsset.decimals),
        originAsset: hyperAsset,
        destinationAsset: midenAsset,
        refundTo: input.burnerAddress,
        recipient: input.accountPublicKey,
        deadline,
        slippageTolerance: input.slippageBps
      };
      const quote = await requestQuote(cfg, request, false);
      const depositAddress = quote.quote.depositAddress as Address | undefined;
      if (!depositAddress) {
        throw new Error('1Click quote missing HyperCore depositAddress');
      }
      const quoteDeadline = resolveQuoteDeadlineMs(
        [quote.quoteRequest?.deadline, quote.quote?.deadline, requestDeadlineMs],
        requestDeadlineMs
      );

      return withPerpsMutex(
        `perps-spot:${input.burnerAddress.toLowerCase()}`,
        async signal => {
          throwIfAborted(signal);
          // Check existing Spot USDC and destination activation state before moving Perp margin.
          const spotState = await deps.infoClient.fetchSpotClearinghouseState(input.burnerAddress, signal);
          const usdcBalance = spotState.balances.find(b => b.coin.toUpperCase() === 'USDC');
          const spotAvailable = BigNumber.max(
            0,
            new BigNumber(usdcBalance?.total ?? '0').minus(usdcBalance?.hold ?? '0')
          );
          let destinationGasFee = new BigNumber(PERPS_HYPERCORE_ACTIVATION_FEE_USD);
          if (typeof deps.infoClient?.fetchUserRole === 'function') {
            try {
              const role = await deps.infoClient.fetchUserRole(depositAddress, signal);
              throwIfAborted(signal);
              if (role !== 'missing') {
                destinationGasFee = new BigNumber(0);
              }
            } catch (err) {
              throwIfAborted(signal);
              if (isAbortError(err)) throw err;
              // Preserve the $1 activation reserve on transient userRole lookup errors.
            }
          }
          const requiredSpot = spotSendAmount.plus(destinationGasFee);
          const deficit = requiredSpot.minus(spotAvailable);

          throwIfAborted(signal);
          const now = getNow();
          const transferId = `perps-ni-wd-${quote.correlationId}`;
          const pendingRow: IPerpsTransfer = {
            id: transferId,
            accountId: input.accountPublicKey,
            burnerIndex: input.burnerIndex,
            burnerAddress: input.burnerAddress,
            direction: 'withdraw',
            rail: 'near-intents',
            status: 'pending',
            amountUsd: formatPerpsDecimal(requiredSpot),
            feeUsd: formatPerpsDecimal(BigNumber.max(0, requiredSpot.minus(quote.quote.amountOutFormatted))),
            expectedNetUsd: formatPerpsDecimal(quote.quote.amountOutFormatted),
            externalId: quote.correlationId,
            depositAddress,
            quoteDeadline,
            createdAt: now,
            updatedAt: now
          };
          await transferStore.add(pendingRow);

          let movedDeficit = false;
          let spotSendStarted = false;
          try {
            if (deficit.gt(0)) {
              throwIfAborted(signal);
              await deps.exchangeClient.usdClassTransfer(
                network,
                input.accountPublicKey,
                input.burnerIndex,
                input.burnerAddress,
                formatPerpsDecimal(deficit),
                false,
                signal
              );
              movedDeficit = true;
            }

            const spotToken = cfg.spotUsdcTokenId ? `USDC:${cfg.spotUsdcTokenId}` : 'USDC';
            throwIfAborted(signal);
            spotSendStarted = true;
            // HyperCore spotSend is off-EVM L1; NEVER invoke /v0/deposit/submit afterwards.
            await deps.exchangeClient.spotSend(
              network,
              input.accountPublicKey,
              input.burnerIndex,
              input.burnerAddress,
              depositAddress,
              spotToken,
              formatPerpsDecimal(spotSendAmount),
              input.credential,
              signal
            );
          } catch (err) {
            const definiteFailure = !spotSendStarted || !isAmbiguousHyperliquidError(err);
            if (definiteFailure) {
              if (movedDeficit) {
                try {
                  await deps.exchangeClient.usdClassTransfer(
                    network,
                    input.accountPublicKey,
                    input.burnerIndex,
                    input.burnerAddress,
                    formatPerpsDecimal(deficit),
                    true
                  );
                } catch {
                  // Preserve the original spotSend failure if Close-Only mode or network rejects rollback.
                }
              }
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

    async pollTransferStatus(row, snapshot, opts?: { closeOnly?: boolean; signal?: AbortSignal }) {
      const signal = opts?.signal;
      throwIfAborted(signal);
      const isRestored = row.restoredFromBackup === true || row.status === 'restored';
      if (!row.depositAddress) {
        if (!isRestored && row.status === 'pending' && getNow() - row.createdAt >= PENDING_UNCONFIRMED_TTL_MS) {
          return {
            status: 'failed',
            errorMessage:
              row.direction === 'withdraw'
                ? 'Pending withdrawal timed out without Hyperliquid confirmation'
                : 'Pending deposit timed out without Miden burn submission'
          };
        }
        return { status: row.status };
      }

      if (
        row.restoredFromBackup !== true &&
        row.status === 'pending' &&
        row.direction === 'withdraw' &&
        typeof deps.infoClient?.fetchUserNonFundingLedgerUpdates === 'function'
      ) {
        const minLedgerTime = row.createdAt - PENDING_LEDGER_LOOKBACK_MS;
        const burnerAddr = row.burnerAddress.toLowerCase() as Address;
        try {
          const updates = await deps.infoClient.fetchUserNonFundingLedgerUpdates(
            burnerAddr,
            Math.max(0, minLedgerTime),
            undefined,
            signal
          );
          throwIfAborted(signal);
          const confirmed = updates.some(entry =>
            isMatchingSpotTransfer(entry, minLedgerTime, burnerAddr, row.depositAddress!, row.amountUsd)
          );
          if (confirmed) {
            return { status: 'submitted' };
          }
          if (getNow() - row.createdAt >= PENDING_LEDGER_NEGATIVE_FAIL_MS) {
            return { status: 'failed', errorMessage: 'Withdrawal was not confirmed on Hyperliquid' };
          }
          return { status: row.status };
        } catch (err) {
          throwIfAborted(signal);
          if (isAbortError(err)) {
            throw err;
          }
          // Fall through to 1Click status on transient ledger errors so already-seen/settled transfers can recover.
        }
      }

      const cfg = getConfig(snapshot, { allowCloseOnly: true });
      if (!cfg) return { status: row.status };

      let statusRes: OneClickStatusResponse;
      try {
        statusRes = await fetchStatus(cfg, row.depositAddress);
      } catch (err) {
        throwIfAborted(signal);
        if (isAbortError(err)) {
          throw err;
        }
        const now = getNow();
        const unconfirmedPendingTimedOut =
          !isRestored &&
          row.status === 'pending' &&
          (row.direction === 'withdraw' || !row.midenTxId) &&
          now - row.createdAt >= PENDING_UNCONFIRMED_TTL_MS;
        if (err instanceof OneClickHttpError && err.status === 404) {
          if (
            unconfirmedPendingTimedOut ||
            now > resolveRowQuoteDeadlineMs(row) + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS
          ) {
            return {
              status: 'failed',
              errorMessage: '1Click deposit quote was not found after expiry'
            };
          }
          return { status: row.status };
        }
        if (
          !isRestored &&
          row.status === 'pending' &&
          row.direction === 'withdraw' &&
          now - row.createdAt >= PENDING_UNCONFIRMED_TTL_MS
        ) {
          return {
            status: 'failed',
            errorMessage: 'Pending withdrawal timed out without Hyperliquid confirmation'
          };
        }
        throw err;
      }
      throwIfAborted(signal);
      return mapOneClickStatusToPollResult(row, statusRes, getNow());
    }
  };
}
