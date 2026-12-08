import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import type { IPredictionsTransfer, PredictionsTransferStatus } from 'lib/miden/db/types';
import { fetchOneClickStatus, requestOneClickQuote } from 'lib/one-click/client';
import { getPredictionsNearIntentsConfig } from 'lib/one-click/config';
import { initiateOneClickMidenDeposit } from 'lib/one-click/tracking';
import type { OneClickAsset } from 'lib/one-click/types';
import { throwIfAborted, withPerpsMutex } from 'lib/perps/lock';
import { PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD, PREDICTIONS_WITHDRAW3_MIN_USD } from 'lib/predictions/config';
import { formatPredictionsDecimal } from 'lib/predictions/precision';
import type { PredictionVenueClient } from 'lib/predictions/venue';
import type { PredictionsNearIntentsFundingConfig } from 'lib/remote-config/schema';

import {
  buildDexiePredictionsTransferStore,
  isAmbiguousHyperliquidError,
  markPredictionsTransferFailedBestEffort,
  sumAvailableFundingUsd,
  type PredictionsFundingAdapter,
  type PredictionsFundingDepositInput,
  type PredictionsFundingPollOptions,
  type PredictionsFundingWithdrawInput,
  type PredictionsTransferStore
} from './adapter';

function pickPredictionsNearPair(cfg: PredictionsNearIntentsFundingConfig): {
  midenAsset: OneClickAsset;
  hyperAsset: OneClickAsset;
} {
  const m = cfg.midenAssets[0];
  const chain = cfg.chains[0];
  const token = chain?.tokens[0];
  if (!m || !chain || !token) {
    throw new Error('Predictions NEAR Intents config is missing Miden or HyperCore USDC pair');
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

function mapOneClickStatusToPredictions(status: string): PredictionsTransferStatus {
  switch (status) {
    case 'SUCCESS':
      return 'completed';
    case 'PROCESSING':
      return 'settling';
    case 'REFUNDED':
      return 'refunded';
    case 'FAILED':
      return 'failed';
    default:
      return 'submitted';
  }
}

export interface NearIntentsPredictionsAdapterDeps {
  getConfig?: typeof getPredictionsNearIntentsConfig;
  requestQuote?: typeof requestOneClickQuote;
  fetchStatus?: typeof fetchOneClickStatus;
  initiateMidenDeposit?: typeof initiateOneClickMidenDeposit;
  venueClient: Pick<
    PredictionVenueClient,
    'fetchSpotClearinghouseState' | 'fetchClearinghouseState' | 'usdClassTransfer' | 'spotSend'
  >;
  transferStore?: PredictionsTransferStore;
  getNow?: () => number;
}

export function buildNearIntentsPredictionsFundingAdapter(
  deps: NearIntentsPredictionsAdapterDeps
): PredictionsFundingAdapter {
  const getConfig = deps.getConfig ?? getPredictionsNearIntentsConfig;
  const requestQuote = deps.requestQuote ?? requestOneClickQuote;
  const fetchStatus = deps.fetchStatus ?? fetchOneClickStatus;
  const initiateMidenDeposit = deps.initiateMidenDeposit ?? initiateOneClickMidenDeposit;
  const transferStore = deps.transferStore ?? buildDexiePredictionsTransferStore();
  const getNow = deps.getNow ?? (() => Date.now());

  function requireConfig(input: { snapshot: PredictionsFundingDepositInput['snapshot']; allowCloseOnly: boolean }) {
    const cfg = getConfig(input.snapshot, { allowCloseOnly: input.allowCloseOnly });
    if (!cfg) throw new Error('Predictions NEAR Intents funding is unavailable');
    return cfg;
  }

  return {
    rail: 'near-intents',

    isAvailable(snapshot, direction) {
      return getConfig(snapshot, { allowCloseOnly: direction === 'withdraw' }) !== null;
    },

    getMinWithdrawUsd: () => PREDICTIONS_WITHDRAW3_MIN_USD,

    async quoteDeposit(input: PredictionsFundingDepositInput) {
      const cfg = requireConfig({ snapshot: input.snapshot, allowCloseOnly: false });
      const { midenAsset, hyperAsset } = pickPredictionsNearPair(cfg);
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
      const inUsd = new BigNumber(input.amountUsd);
      const outUsd = new BigNumber(res.quote.amountOutFormatted);
      const activationFee = input.burnerActivated ? 0 : PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD;
      return {
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: formatPredictionsDecimal(inUsd),
        feeUsd: formatPredictionsDecimal(BigNumber.max(0, inUsd.minus(outUsd))),
        activationFeeUsd: formatPredictionsDecimal(activationFee),
        estimatedNetUsd: formatPredictionsDecimal(BigNumber.max(0, outUsd.minus(activationFee))),
        estimatedSeconds: res.quote.timeEstimate ?? 15
      };
    },

    async executeDeposit(input: PredictionsFundingDepositInput) {
      const cfg = requireConfig({ snapshot: input.snapshot, allowCloseOnly: false });
      const { midenAsset, hyperAsset } = pickPredictionsNearPair(cfg);
      const deadline = new Date(getNow() + 10 * 60_000).toISOString();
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
      const activationFee = input.burnerActivated ? 0 : PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD;
      const netUsd = BigNumber.max(0, new BigNumber(quote.quote.amountOutFormatted).minus(activationFee));
      const transferId = `pred-ni-dep-${quote.correlationId}`;
      const pendingRow: IPredictionsTransfer = {
        id: transferId,
        accountId: input.accountPublicKey,
        burnerIndex: input.burnerIndex,
        burnerAddress: input.burnerAddress,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'pending',
        amountUsd: formatPredictionsDecimal(input.amountUsd),
        feeUsd: formatPredictionsDecimal(
          BigNumber.max(0, new BigNumber(input.amountUsd).minus(quote.quote.amountOutFormatted))
        ),
        expectedNetUsd: formatPredictionsDecimal(netUsd),
        externalId: quote.correlationId,
        depositAddress: quote.quote.depositAddress,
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

    async quoteWithdraw(input: PredictionsFundingWithdrawInput) {
      const cfg = requireConfig({ snapshot: input.snapshot, allowCloseOnly: true });
      const { midenAsset, hyperAsset } = pickPredictionsNearPair(cfg);
      const deadline = new Date(getNow() + 10 * 60_000).toISOString();
      const req = {
        amount: toBaseUnits(input.amountUsd, hyperAsset.decimals),
        originAsset: hyperAsset,
        destinationAsset: midenAsset,
        refundTo: input.burnerAddress,
        recipient: input.accountPublicKey,
        deadline,
        slippageTolerance: input.slippageBps
      };
      const res = await requestQuote(cfg, req, true);
      const inUsd = new BigNumber(input.amountUsd);
      const outUsd = new BigNumber(res.quote.amountOutFormatted);
      return {
        rail: 'near-intents',
        direction: 'withdraw',
        inputAmountUsd: formatPredictionsDecimal(inUsd),
        feeUsd: formatPredictionsDecimal(BigNumber.max(0, inUsd.minus(outUsd))),
        activationFeeUsd: '0',
        estimatedNetUsd: formatPredictionsDecimal(outUsd),
        estimatedSeconds: res.quote.timeEstimate ?? 20
      };
    },

    async executeWithdraw(input: PredictionsFundingWithdrawInput) {
      const cfg = requireConfig({ snapshot: input.snapshot, allowCloseOnly: true });
      if (!cfg.spotUsdcTokenId) {
        throw new Error('Spot USDC token ID is required for Predictions NEAR Intents withdrawal');
      }
      const { midenAsset, hyperAsset } = pickPredictionsNearPair(cfg);
      const network = input.snapshot.config?.predictions?.isTestnet ? 'testnet' : 'mainnet';
      const deadline = new Date(getNow() + 10 * 60_000).toISOString();
      const request = {
        amount: toBaseUnits(input.amountUsd, hyperAsset.decimals),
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

      const spotToken = `USDC:${cfg.spotUsdcTokenId.toLowerCase()}`;
      const lockTimeoutMs = input.credential === undefined ? 90_000 : 15_000;

      return withPerpsMutex(
        `predictions-spot:${input.burnerAddress.toLowerCase()}`,
        async signal => {
          throwIfAborted(signal);
          // Pre-check Spot + stray Perp withdrawable capacity BEFORE persisting a pending withdrawal row.
          const { spotAvailable, totalAvailable } = await sumAvailableFundingUsd(
            deps.venueClient,
            input.burnerAddress,
            signal
          );
          const requested = new BigNumber(input.amountUsd);
          if (totalAvailable.lt(requested)) {
            throw new Error('Insufficient HyperCore USDC balance for Predictions withdrawal');
          }

          throwIfAborted(signal);
          const now = getNow();
          const transferId = `pred-ni-wd-${quote.correlationId}`;
          const pendingRow: IPredictionsTransfer = {
            id: transferId,
            accountId: input.accountPublicKey,
            burnerIndex: input.burnerIndex,
            burnerAddress: input.burnerAddress,
            direction: 'withdraw',
            rail: 'near-intents',
            status: 'pending',
            amountUsd: formatPredictionsDecimal(requested),
            feeUsd: formatPredictionsDecimal(BigNumber.max(0, requested.minus(quote.quote.amountOutFormatted))),
            expectedNetUsd: formatPredictionsDecimal(quote.quote.amountOutFormatted),
            externalId: quote.correlationId,
            depositAddress,
            createdAt: now,
            updatedAt: now
          };
          await transferStore.add(pendingRow);

          const deficit = requested.minus(spotAvailable);
          let spotSendStarted = false;
          try {
            if (deficit.gt(0)) {
              throwIfAborted(signal);
              await deps.venueClient.usdClassTransfer(
                network,
                input.accountPublicKey,
                input.burnerIndex,
                input.burnerAddress,
                formatPredictionsDecimal(deficit),
                false,
                signal
              );
            }

            throwIfAborted(signal);
            spotSendStarted = true;
            await deps.venueClient.spotSend(
              network,
              input.accountPublicKey,
              input.burnerIndex,
              input.burnerAddress,
              depositAddress,
              spotToken,
              formatPredictionsDecimal(requested),
              input.credential,
              signal
            );
          } catch (err) {
            // Never roll Spot back into Perp on failure; preserve ambiguous post-dispatch settlements.
            if (!spotSendStarted || !isAmbiguousHyperliquidError(err)) {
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
        },
        lockTimeoutMs
      );
    },

    async pollTransferStatus(row, snapshot, opts?: PredictionsFundingPollOptions) {
      throwIfAborted(opts?.signal);
      if (!row.depositAddress) return { status: row.status };
      const cfg = getConfig(snapshot, { allowCloseOnly: true });
      if (!cfg) return { status: row.status };
      const statusRes = await fetchStatus(cfg, row.depositAddress, undefined, undefined, undefined, opts?.signal);
      throwIfAborted(opts?.signal);
      return {
        status: mapOneClickStatusToPredictions(statusRes.status),
        txHash: statusRes.swapDetails?.destinationChainTxHashes?.[0]?.hash,
        errorMessage: statusRes.swapDetails?.refundReason
      };
    }
  };
}
