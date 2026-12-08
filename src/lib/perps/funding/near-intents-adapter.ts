import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import type { IPerpsTransfer, PerpsTransferStatus } from 'lib/miden/db/types';
import { fetchOneClickStatus, requestOneClickQuote } from 'lib/one-click/client';
import { getPerpsNearIntentsConfig } from 'lib/one-click/config';
import { initiateOneClickMidenDeposit } from 'lib/one-click/tracking';
import type { OneClickAsset } from 'lib/one-click/types';
import { PERPS_HYPERCORE_ACTIVATION_FEE_USD, PERPS_WITHDRAW3_MIN_USD } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { throwIfAborted, withPerpsMutex } from 'lib/perps/lock';
import { formatPerpsDecimal } from 'lib/perps/precision';
import type { PerpsNearIntentsFundingConfig } from 'lib/remote-config/schema';

import {
  buildDexiePerpsTransferStore,
  isAmbiguousHyperliquidError,
  markPerpsTransferFailedBestEffort,
  type PerpsFundingAdapter,
  type PerpsFundingDepositInput,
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

function mapOneClickStatusToPerps(status: string): PerpsTransferStatus {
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

export interface NearIntentsPerpsAdapterDeps {
  getConfig?: typeof getPerpsNearIntentsConfig;
  requestQuote?: typeof requestOneClickQuote;
  fetchStatus?: typeof fetchOneClickStatus;
  initiateMidenDeposit?: typeof initiateOneClickMidenDeposit;
  exchangeClient: PerpsExchangeClient;
  infoClient: PerpsInfoClient;
  transferStore?: PerpsTransferStore;
  getNow?: () => number;
}

export function buildNearIntentsPerpsFundingAdapter(deps: NearIntentsPerpsAdapterDeps): PerpsFundingAdapter {
  const getConfig = deps.getConfig ?? getPerpsNearIntentsConfig;
  const requestQuote = deps.requestQuote ?? requestOneClickQuote;
  const fetchStatus = deps.fetchStatus ?? fetchOneClickStatus;
  const initiateMidenDeposit = deps.initiateMidenDeposit ?? initiateOneClickMidenDeposit;
  const transferStore = deps.transferStore ?? buildDexiePerpsTransferStore();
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
        inputAmountUsd: formatPerpsDecimal(inUsd),
        feeUsd: formatPerpsDecimal(BigNumber.max(0, inUsd.minus(outUsd))),
        activationFeeUsd: '0',
        estimatedNetUsd: formatPerpsDecimal(outUsd),
        estimatedSeconds: res.quote.timeEstimate ?? 20
      };
    },

    async executeWithdraw(input: PerpsFundingWithdrawInput) {
      const cfg = requireConfig({ snapshot: input.snapshot, allowCloseOnly: true });
      const { midenAsset, hyperAsset } = pickPerpsNearPair(cfg);
      const network = input.snapshot.config?.perps?.isTestnet ? 'testnet' : 'mainnet';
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

      return withPerpsMutex(
        `perps-spot:${input.burnerAddress.toLowerCase()}`,
        async signal => {
          throwIfAborted(signal);
          // Check existing Spot USDC before moving only the needed deficit out of Perp margin.
          const spotState = await deps.infoClient.fetchSpotClearinghouseState(input.burnerAddress, signal);
          const usdcBalance = spotState.balances.find(b => b.coin.toUpperCase() === 'USDC');
          const spotAvailable = BigNumber.max(
            0,
            new BigNumber(usdcBalance?.total ?? '0').minus(usdcBalance?.hold ?? '0')
          );
          const requested = new BigNumber(input.amountUsd);
          const deficit = requested.minus(spotAvailable);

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
            amountUsd: formatPerpsDecimal(requested),
            feeUsd: formatPerpsDecimal(BigNumber.max(0, requested.minus(quote.quote.amountOutFormatted))),
            expectedNetUsd: formatPerpsDecimal(quote.quote.amountOutFormatted),
            externalId: quote.correlationId,
            depositAddress,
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
              formatPerpsDecimal(requested),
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
      throwIfAborted(opts?.signal);
      if (!row.depositAddress) return { status: row.status };
      const cfg = getConfig(snapshot, { allowCloseOnly: true });
      if (!cfg) return { status: row.status };
      const statusRes = await fetchStatus(cfg, row.depositAddress);
      throwIfAborted(opts?.signal);
      return {
        status: mapOneClickStatusToPerps(statusRes.status),
        txHash: statusRes.swapDetails?.destinationChainTxHashes?.[0]?.hash,
        errorMessage: statusRes.swapDetails?.refundReason
      };
    }
  };
}
