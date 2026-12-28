import BigNumber from 'bignumber.js';
import { isAddress, type Address } from 'viem';

import type { MarketDepositVenue } from 'lib/miden/db/types';
import { fetchOneClickStatus, OneClickHttpError, requestOneClickQuote } from 'lib/one-click/client';
import { NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS } from 'lib/one-click/expiry';
import { initiateOneClickMidenDeposit } from 'lib/one-click/tracking';
import type { OneClickAsset, OneClickQuoteRequest, OneClickStatusResponse } from 'lib/one-click/types';
import { isAmbiguousHyperliquidError } from 'lib/perps/funding/adapter';
import { throwIfAborted, withPerpsMutex } from 'lib/perps/lock';
import type { PerpsNonFundingLedgerUpdate, PerpsUserRole, SpotClearinghouseState } from 'lib/perps/types';
import type { PlatformAuthCredential } from 'lib/platform-auth/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsNearIntentsFundingConfig, PredictionsNearIntentsFundingConfig } from 'lib/remote-config/schema';

export type NearIntentsFundingConfigAny = PerpsNearIntentsFundingConfig | PredictionsNearIntentsFundingConfig;

const QUOTE_DEADLINE_WINDOW_MS = 10 * 60_000;
const PENDING_LEDGER_LOOKBACK_MS = 5_000;
const PENDING_LEDGER_NEGATIVE_FAIL_MS = 120_000;
const PENDING_UNCONFIRMED_TTL_MS = 600_000;
const SUBMITTED_UNARRIVED_TTL_MS = 3_600_000;

function pickNearPair(
  cfg: NearIntentsFundingConfigAny,
  label: string
): {
  midenAsset: OneClickAsset;
  hyperAsset: OneClickAsset;
} {
  const m = cfg.midenAssets[0];
  const chain = cfg.chains[0];
  const token = chain?.tokens[0];
  if (!m || !chain || !token) {
    throw new Error(`${label} NEAR Intents config is missing Miden or HyperCore USDC pair`);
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

function resolveRowQuoteDeadlineMs(
  row: { quoteDeadline?: number; createdAt: number },
  statusRes?: OneClickStatusResponse
): number {
  return resolveQuoteDeadlineMs(
    [row.quoteDeadline, statusRes?.quoteResponse?.quoteRequest?.deadline, statusRes?.quoteResponse?.quote?.deadline],
    row.createdAt + QUOTE_DEADLINE_WINDOW_MS
  );
}

function resolveWithdrawSpotSendAmount(
  amountUsd: string,
  activationFeeUsd: number
): { gross: BigNumber; spotSendAmount: BigNumber } {
  const gross = new BigNumber(amountUsd);
  const spotSendAmount = gross.minus(activationFeeUsd);
  if (!gross.isFinite() || !spotSendAmount.isFinite() || spotSendAmount.lte(0)) {
    throw new RangeError(
      `Withdrawal amount ($${amountUsd}) must exceed HyperCore's $${activationFeeUsd} activation reserve`
    );
  }
  return { gross, spotSendAmount };
}

function isMatchingSpotTransfer(
  entry: PerpsNonFundingLedgerUpdate,
  minLedgerTime: number,
  burnerAddr: string,
  depositAddress: string,
  amountUsd: string,
  activationFeeUsd: number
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
  const expectedAfterActivation = expectedGross.minus(activationFeeUsd);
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

function isNotFoundStatusError(err: unknown): boolean {
  if (err instanceof OneClickHttpError) {
    return err.status === 404;
  }
  if (typeof err === 'object' && err !== null && 'status' in err && err.status === 404) {
    return true;
  }
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /\b404\b|not found/i.test(msg);
}

export interface NearIntentsCoreRow {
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
  depositAddress?: string;
  midenTxId?: string;
  quoteDeadline?: number;
  createdAt: number;
  updatedAt: number;
  restoredFromBackup?: boolean;
}

export interface BuildNearIntentsCoreOptions<TRow extends NearIntentsCoreRow> {
  label: 'Perps' | 'Predictions';
  idPrefix: 'perps-ni' | 'pred-ni';
  mutexPrefix: 'perps-spot' | 'predictions-spot';
  activationFeeUsd: number;
  minWithdrawUsd: number;
  withdrawStrategy: 'perp-first' | 'spot-first';
  getConfig: (
    snapshot: BridgeConfigSnapshot,
    opts?: { allowCloseOnly?: boolean }
  ) => NearIntentsFundingConfigAny | null;
  requestQuote?: typeof requestOneClickQuote;
  fetchStatus?: typeof fetchOneClickStatus;
  initiateMidenDeposit?: typeof initiateOneClickMidenDeposit;
  wakeTransactionProcessor?: () => void | Promise<void>;
  transferStore: {
    add: (row: TRow) => Promise<void>;
    update: (id: string, patch: Partial<TRow>) => Promise<void>;
  };
  markFailedBestEffort: (id: string, err: unknown, updatedAt: number) => Promise<void>;
  getNow?: () => number;
  formatDecimal: (val: BigNumber.Value) => string;
  getNetwork: (snapshot: BridgeConfigSnapshot) => 'testnet' | 'mainnet';
  isAmbiguousWithdrawError?: (err: unknown) => boolean;
  venue: {
    fetchSpotClearinghouseState: (user: Address, signal?: AbortSignal) => Promise<SpotClearinghouseState>;
    fetchUserRole?: (user: Address, signal?: AbortSignal) => Promise<PerpsUserRole>;
    fetchUserNonFundingLedgerUpdates?: (
      user: Address,
      startTime: number,
      endTime?: number,
      signal?: AbortSignal
    ) => Promise<PerpsNonFundingLedgerUpdate[]>;
    usdClassTransfer: (
      network: 'testnet' | 'mainnet',
      accountPublicKey: string,
      burnerIndex: number,
      burnerAddress: Address,
      amount: string,
      toPerp: boolean,
      signal?: AbortSignal
    ) => Promise<unknown>;
    spotSend: (
      network: 'testnet' | 'mainnet',
      accountPublicKey: string,
      burnerIndex: number,
      burnerAddress: Address,
      destination: Address,
      token: string,
      amount: string,
      credential: string | undefined,
      signal?: AbortSignal,
      platformCredential?: PlatformAuthCredential
    ) => Promise<unknown>;
    sumAvailableFundingUsd?: (
      burnerAddress: Address,
      signal?: AbortSignal
    ) => Promise<{ spotAvailable: BigNumber; totalAvailable: BigNumber }>;
  };
}

/**
 * Shared NEAR Intents 1Click deposit/withdrawal/polling adapter parameterized for both
 * Perps (Perp-first with rollback) and Predictions (Spot-first HIP-4 without rollback).
 */
export function buildNearIntentsAdapterCore<TRow extends NearIntentsCoreRow, TStatus extends string = TRow['status']>(
  deps: BuildNearIntentsCoreOptions<TRow>
) {
  const requestQuote = deps.requestQuote ?? requestOneClickQuote;
  const fetchStatus = deps.fetchStatus ?? fetchOneClickStatus;
  const initiateMidenDeposit = deps.initiateMidenDeposit ?? initiateOneClickMidenDeposit;
  const getNow = deps.getNow ?? (() => Date.now());
  const isAmbiguous = deps.isAmbiguousWithdrawError ?? isAmbiguousHyperliquidError;

  function requireConfig(snapshot: BridgeConfigSnapshot, allowCloseOnly: boolean): NearIntentsFundingConfigAny {
    const cfg = deps.getConfig(snapshot, { allowCloseOnly });
    if (!cfg) throw new Error(`${deps.label} NEAR Intents funding is unavailable`);
    return cfg;
  }

  function buildQuoteRequest(params: {
    amountUsd: string;
    originAsset: OneClickAsset;
    destinationAsset: OneClickAsset;
    refundTo: string;
    recipient: string;
    slippageBps: number;
    deadlineMs?: number;
  }): OneClickQuoteRequest {
    return {
      amount: toBaseUnits(params.amountUsd, params.originAsset.decimals),
      originAsset: params.originAsset,
      destinationAsset: params.destinationAsset,
      refundTo: params.refundTo,
      recipient: params.recipient,
      deadline: new Date(params.deadlineMs ?? getNow() + QUOTE_DEADLINE_WINDOW_MS).toISOString(),
      slippageTolerance: params.slippageBps
    };
  }

  function mapOneClickStatusToPollResult(
    row: Pick<
      NearIntentsCoreRow,
      'status' | 'direction' | 'midenTxId' | 'quoteDeadline' | 'createdAt' | 'restoredFromBackup'
    > & { status: TStatus },
    statusRes: OneClickStatusResponse,
    now: number
  ): { status: TStatus; txHash?: string; errorMessage?: string } {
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
        return { status: 'completed' as TStatus, txHash, errorMessage: refundReason };
      case 'PROCESSING':
        return { status: 'settling' as TStatus, txHash, errorMessage: refundReason };
      case 'REFUNDED':
        return { status: 'refunded' as TStatus, txHash, errorMessage: refundReason };
      case 'FAILED':
        return {
          status: 'failed' as TStatus,
          txHash,
          errorMessage: refundReason ?? '1Click transfer failed'
        };
      case 'KNOWN_DEPOSIT_TX':
        if (
          now > deadlineMs + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS &&
          now - row.createdAt >= SUBMITTED_UNARRIVED_TTL_MS
        ) {
          return {
            status: 'failed' as TStatus,
            txHash,
            errorMessage: '1Click transfer stalled before processing past expiry'
          };
        }
        return { status: isRestored ? row.status : ('submitted' as TStatus), txHash, errorMessage: refundReason };
      case 'PENDING_DEPOSIT':
      case 'INCOMPLETE_DEPOSIT':
        if (unconfirmedPendingTimedOut) {
          return {
            status: 'failed' as TStatus,
            errorMessage:
              row.direction === 'withdraw'
                ? 'Pending withdrawal timed out without Hyperliquid confirmation'
                : 'Pending deposit timed out without Miden burn submission'
          };
        }
        if (now > deadlineMs + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS) {
          return {
            status: 'failed' as TStatus,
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
            status: 'failed' as TStatus,
            txHash,
            errorMessage: refundReason ?? '1Click transfer stalled with unrecognized status past expiry'
          };
        }
        return { status: row.status, txHash, errorMessage: refundReason };
    }
  }

  return {
    rail: 'near-intents' as const,

    isAvailable(snapshot: BridgeConfigSnapshot, direction: 'deposit' | 'withdraw') {
      return deps.getConfig(snapshot, { allowCloseOnly: direction === 'withdraw' }) !== null;
    },

    getMinWithdrawUsd: () => deps.minWithdrawUsd,

    async quoteDeposit(input: {
      snapshot: BridgeConfigSnapshot;
      amountUsd: string;
      accountPublicKey: string;
      burnerAddress: Address;
      burnerActivated: boolean;
      slippageBps: number;
    }) {
      const cfg = requireConfig(input.snapshot, false);
      const { midenAsset, hyperAsset } = pickNearPair(cfg, deps.label);
      const req = buildQuoteRequest({
        amountUsd: input.amountUsd,
        originAsset: midenAsset,
        destinationAsset: hyperAsset,
        refundTo: input.accountPublicKey,
        recipient: input.burnerAddress,
        slippageBps: input.slippageBps
      });
      const res = await requestQuote(cfg, req, true);
      const inUsd = new BigNumber(input.amountUsd);
      const outUsd = new BigNumber(res.quote.amountOutFormatted);
      const activationFee = input.burnerActivated ? 0 : deps.activationFeeUsd;
      return {
        rail: 'near-intents' as const,
        direction: 'deposit' as const,
        inputAmountUsd: deps.formatDecimal(inUsd),
        feeUsd: deps.formatDecimal(BigNumber.max(0, inUsd.minus(outUsd))),
        activationFeeUsd: deps.formatDecimal(activationFee),
        estimatedNetUsd: deps.formatDecimal(BigNumber.max(0, outUsd.minus(activationFee))),
        estimatedSeconds: res.quote.timeEstimate ?? 15
      };
    },

    async executeDeposit(input: {
      snapshot: BridgeConfigSnapshot;
      accountPublicKey: string;
      burnerIndex: number;
      burnerAddress: Address;
      burnerActivated: boolean;
      amountUsd: string;
      slippageBps: number;
      returnPath?: string;
    }) {
      const cfg = requireConfig(input.snapshot, false);
      const venue: MarketDepositVenue = deps.label === 'Predictions' ? 'predictions' : 'perps';
      const { midenAsset, hyperAsset } = pickNearPair(cfg, deps.label);
      const requestDeadlineMs = getNow() + QUOTE_DEADLINE_WINDOW_MS;
      const request = buildQuoteRequest({
        amountUsd: input.amountUsd,
        originAsset: midenAsset,
        destinationAsset: hyperAsset,
        refundTo: input.accountPublicKey,
        recipient: input.burnerAddress,
        slippageBps: input.slippageBps,
        deadlineMs: requestDeadlineMs
      });
      const quote = await requestQuote(cfg, request, false);
      const now = getNow();
      const quoteDeadline = resolveQuoteDeadlineMs(
        [quote.quoteRequest?.deadline, quote.quote?.deadline, requestDeadlineMs],
        requestDeadlineMs
      );
      const activationFee = input.burnerActivated ? 0 : deps.activationFeeUsd;
      const netUsd = BigNumber.max(0, new BigNumber(quote.quote.amountOutFormatted).minus(activationFee));
      const transferId = `${deps.idPrefix}-dep-${quote.correlationId}`;
      const pendingRow = {
        id: transferId,
        accountId: input.accountPublicKey,
        burnerIndex: input.burnerIndex,
        burnerAddress: input.burnerAddress,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'pending',
        amountUsd: deps.formatDecimal(input.amountUsd),
        feeUsd: deps.formatDecimal(
          BigNumber.max(0, new BigNumber(input.amountUsd).minus(quote.quote.amountOutFormatted))
        ),
        expectedNetUsd: deps.formatDecimal(netUsd),
        externalId: quote.correlationId,
        depositAddress: quote.quote.depositAddress,
        quoteDeadline,
        createdAt: now,
        updatedAt: now
      } as TRow;
      await deps.transferStore.add(pendingRow);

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
            faucetId: midenAsset.faucetId!,
            marketDeposit: {
              venue,
              transferId,
              burnerIndex: input.burnerIndex,
              burnerAddress: input.burnerAddress,
              rail: 'near-intents',
              amountUsd: deps.formatDecimal(input.amountUsd),
              expectedNetUsd: deps.formatDecimal(netUsd),
              ...(input.returnPath ? { returnPath: input.returnPath } : {})
            }
          },
          undefined,
          true
        );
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

      if (deps.wakeTransactionProcessor) {
        try {
          await deps.wakeTransactionProcessor();
        } catch (err) {
          console.warn(
            `[${deps.label.toLowerCase()}] Failed to wake Miden transaction processor after NEAR Intents deposit:`,
            err
          );
        }
      }

      return {
        transfer: {
          ...pendingRow,
          status: 'submitted',
          midenTxId,
          updatedAt
        } as TRow
      };
    },

    async quoteWithdraw(input: {
      snapshot: BridgeConfigSnapshot;
      amountUsd: string;
      accountPublicKey: string;
      burnerAddress: Address;
      slippageBps: number;
    }) {
      const cfg = requireConfig(input.snapshot, true);
      const { midenAsset, hyperAsset } = pickNearPair(cfg, deps.label);
      const { gross, spotSendAmount } = resolveWithdrawSpotSendAmount(input.amountUsd, deps.activationFeeUsd);
      const req = buildQuoteRequest({
        amountUsd: deps.formatDecimal(spotSendAmount),
        originAsset: hyperAsset,
        destinationAsset: midenAsset,
        refundTo: input.burnerAddress,
        recipient: input.accountPublicKey,
        slippageBps: input.slippageBps
      });
      const res = await requestQuote(cfg, req, true);
      const outUsd = new BigNumber(res.quote.amountOutFormatted);
      return {
        rail: 'near-intents' as const,
        direction: 'withdraw' as const,
        inputAmountUsd: deps.formatDecimal(gross),
        feeUsd: deps.formatDecimal(BigNumber.max(0, gross.minus(outUsd))),
        activationFeeUsd: deps.formatDecimal(deps.activationFeeUsd),
        estimatedNetUsd: deps.formatDecimal(outUsd),
        estimatedSeconds: res.quote.timeEstimate ?? 20
      };
    },

    async executeWithdraw(input: {
      snapshot: BridgeConfigSnapshot;
      accountPublicKey: string;
      burnerIndex: number;
      burnerAddress: Address;
      amountUsd: string;
      slippageBps: number;
      credential?: string;
      platformCredential?: PlatformAuthCredential;
    }) {
      const cfg = requireConfig(input.snapshot, true);
      if (deps.withdrawStrategy === 'spot-first' && !cfg.spotUsdcTokenId) {
        throw new Error(`Spot USDC token ID is required for ${deps.label} NEAR Intents withdrawal`);
      }
      const { midenAsset, hyperAsset } = pickNearPair(cfg, deps.label);
      const { spotSendAmount } = resolveWithdrawSpotSendAmount(input.amountUsd, deps.activationFeeUsd);
      const network = deps.getNetwork(input.snapshot);
      const requestDeadlineMs = getNow() + QUOTE_DEADLINE_WINDOW_MS;
      const request = buildQuoteRequest({
        amountUsd: deps.formatDecimal(spotSendAmount),
        originAsset: hyperAsset,
        destinationAsset: midenAsset,
        refundTo: input.burnerAddress,
        recipient: input.accountPublicKey,
        slippageBps: input.slippageBps,
        deadlineMs: requestDeadlineMs
      });
      const quote = await requestQuote(cfg, request, false);
      const rawDepositAddress = quote.quote.depositAddress;
      if (!rawDepositAddress || !isAddress(rawDepositAddress, { strict: false })) {
        throw new Error('1Click quote missing HyperCore depositAddress');
      }
      const depositAddress: Address = rawDepositAddress;
      const quoteDeadline = resolveQuoteDeadlineMs(
        [quote.quoteRequest?.deadline, quote.quote?.deadline, requestDeadlineMs],
        requestDeadlineMs
      );

      const spotToken =
        deps.withdrawStrategy === 'spot-first' && cfg.spotUsdcTokenId
          ? `USDC:${cfg.spotUsdcTokenId.toLowerCase()}`
          : cfg.spotUsdcTokenId
            ? `USDC:${cfg.spotUsdcTokenId}`
            : 'USDC';
      const lockTimeoutMs = input.credential === undefined && input.platformCredential === undefined ? 90_000 : 15_000;

      return withPerpsMutex(
        `${deps.mutexPrefix}:${input.burnerAddress.toLowerCase()}`,
        async signal => {
          throwIfAborted(signal);
          let destinationGasFee = new BigNumber(deps.activationFeeUsd);
          if (typeof deps.venue.fetchUserRole === 'function') {
            try {
              const role = await deps.venue.fetchUserRole(depositAddress, signal);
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

          let spotAvailable: BigNumber;
          if (deps.withdrawStrategy === 'spot-first' && deps.venue.sumAvailableFundingUsd) {
            const avail = await deps.venue.sumAvailableFundingUsd(input.burnerAddress, signal);
            spotAvailable = avail.spotAvailable;
            if (avail.totalAvailable.lt(requiredSpot)) {
              throw new Error(`Insufficient HyperCore USDC balance for ${deps.label} withdrawal`);
            }
          } else {
            const spotState = await deps.venue.fetchSpotClearinghouseState(input.burnerAddress, signal);
            const usdcBalance = spotState.balances.find(b => b.coin.toUpperCase() === 'USDC');
            spotAvailable = BigNumber.max(0, new BigNumber(usdcBalance?.total ?? '0').minus(usdcBalance?.hold ?? '0'));
          }

          const deficit = requiredSpot.minus(spotAvailable);
          throwIfAborted(signal);
          const now = getNow();
          const transferId = `${deps.idPrefix}-wd-${quote.correlationId}`;
          const pendingRow = {
            id: transferId,
            accountId: input.accountPublicKey,
            burnerIndex: input.burnerIndex,
            burnerAddress: input.burnerAddress,
            direction: 'withdraw',
            rail: 'near-intents',
            status: 'pending',
            amountUsd: deps.formatDecimal(requiredSpot),
            feeUsd: deps.formatDecimal(BigNumber.max(0, requiredSpot.minus(quote.quote.amountOutFormatted))),
            expectedNetUsd: deps.formatDecimal(quote.quote.amountOutFormatted),
            externalId: quote.correlationId,
            depositAddress,
            quoteDeadline,
            createdAt: now,
            updatedAt: now
          } as TRow;
          await deps.transferStore.add(pendingRow);

          let movedDeficit = false;
          let spotSendStarted = false;
          try {
            if (deficit.gt(0)) {
              throwIfAborted(signal);
              await deps.venue.usdClassTransfer(
                network,
                input.accountPublicKey,
                input.burnerIndex,
                input.burnerAddress,
                deps.formatDecimal(deficit),
                false,
                signal
              );
              movedDeficit = true;
            }

            throwIfAborted(signal);
            spotSendStarted = true;
            // HyperCore spotSend is off-EVM L1; NEVER invoke /v0/deposit/submit afterwards.
            await (input.platformCredential !== undefined
              ? deps.venue.spotSend(
                  network,
                  input.accountPublicKey,
                  input.burnerIndex,
                  input.burnerAddress,
                  depositAddress,
                  spotToken,
                  deps.formatDecimal(spotSendAmount),
                  input.credential,
                  signal,
                  input.platformCredential
                )
              : deps.venue.spotSend(
                  network,
                  input.accountPublicKey,
                  input.burnerIndex,
                  input.burnerAddress,
                  depositAddress,
                  spotToken,
                  deps.formatDecimal(spotSendAmount),
                  input.credential,
                  signal
                ));
          } catch (err) {
            const definiteFailure = !spotSendStarted || !isAmbiguous(err);
            if (definiteFailure) {
              if (deps.withdrawStrategy === 'perp-first' && movedDeficit) {
                try {
                  await deps.venue.usdClassTransfer(
                    network,
                    input.accountPublicKey,
                    input.burnerIndex,
                    input.burnerAddress,
                    deps.formatDecimal(deficit),
                    true
                  );
                } catch {
                  // Preserve original spotSend failure if Close-Only / network rejects rollback.
                }
              }
              await deps.markFailedBestEffort(transferId, err, getNow());
            }
            throw err;
          }

          const updatedAt = getNow();
          await deps.transferStore.update(transferId, {
            status: 'submitted',
            updatedAt
          } as Partial<TRow>);
          return {
            transfer: {
              ...pendingRow,
              status: 'submitted',
              updatedAt
            } as TRow
          };
        },
        lockTimeoutMs
      );
    },

    async pollTransferStatus(
      row: {
        burnerAddress: string;
        direction: 'deposit' | 'withdraw';
        depositAddress?: string;
        amountUsd: string;
        midenTxId?: string;
        quoteDeadline?: number;
        status: TStatus;
        createdAt: number;
        restoredFromBackup?: boolean;
      },
      snapshot: BridgeConfigSnapshot,
      opts?: { closeOnly?: boolean; signal?: AbortSignal }
    ) {
      const signal = opts?.signal;
      throwIfAborted(signal);
      const isRestored = row.restoredFromBackup === true || row.status === 'restored';
      if (!row.depositAddress) {
        if (!isRestored && row.status === 'pending' && getNow() - row.createdAt >= PENDING_UNCONFIRMED_TTL_MS) {
          return {
            status: 'failed' as TStatus,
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
        typeof deps.venue.fetchUserNonFundingLedgerUpdates === 'function'
      ) {
        const minLedgerTime = row.createdAt - PENDING_LEDGER_LOOKBACK_MS;
        const burnerAddr = row.burnerAddress.toLowerCase() as Address;
        try {
          const updates = await deps.venue.fetchUserNonFundingLedgerUpdates(
            burnerAddr,
            Math.max(0, minLedgerTime),
            undefined,
            signal
          );
          throwIfAborted(signal);
          const confirmed = updates.some(entry =>
            isMatchingSpotTransfer(
              entry,
              minLedgerTime,
              burnerAddr,
              row.depositAddress!,
              row.amountUsd,
              deps.activationFeeUsd
            )
          );
          if (confirmed) {
            return { status: 'submitted' as TStatus };
          }
          if (getNow() - row.createdAt >= PENDING_LEDGER_NEGATIVE_FAIL_MS) {
            return { status: 'failed' as TStatus, errorMessage: 'Withdrawal was not confirmed on Hyperliquid' };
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

      const cfg = deps.getConfig(snapshot, { allowCloseOnly: true });
      if (!cfg) return { status: row.status };

      let statusRes: OneClickStatusResponse;
      try {
        statusRes =
          signal !== undefined
            ? await fetchStatus(cfg, row.depositAddress, undefined, undefined, undefined, signal)
            : await fetchStatus(cfg, row.depositAddress);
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
        if (isNotFoundStatusError(err)) {
          if (
            unconfirmedPendingTimedOut ||
            now > resolveRowQuoteDeadlineMs(row) + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS
          ) {
            return {
              status: 'failed' as TStatus,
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
            status: 'failed' as TStatus,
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
