import BigNumber from 'bignumber.js';
import { isAddress, type Address } from 'viem';

import { fetchOneClickStatus, requestOneClickQuote } from 'lib/one-click/client';
import { initiateOneClickMidenDeposit } from 'lib/one-click/tracking';
import type { OneClickAsset, OneClickQuoteRequest } from 'lib/one-click/types';
import { isAmbiguousHyperliquidError } from 'lib/perps/funding/adapter';
import { throwIfAborted, withPerpsMutex } from 'lib/perps/lock';
import type { SpotClearinghouseState } from 'lib/perps/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsNearIntentsFundingConfig, PredictionsNearIntentsFundingConfig } from 'lib/remote-config/schema';

export type NearIntentsFundingConfigAny = PerpsNearIntentsFundingConfig | PredictionsNearIntentsFundingConfig;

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

function isNotFoundStatusError(err: unknown): boolean {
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
  createdAt: number;
  updatedAt: number;
}

export interface BuildNearIntentsCoreOptions<TRow extends NearIntentsCoreRow, TStatus extends string> {
  label: 'Perps' | 'Predictions';
  idPrefix: 'perps-ni' | 'pred-ni';
  mutexPrefix: 'perps-spot' | 'predictions-spot';
  activationFeeUsd: number;
  minWithdrawUsd: number;
  withdrawStrategy: 'perp-first' | 'spot-first';
  quoteExpiryMs?: number;
  incompleteDepositMessage?: string;
  passSignalToFetchStatus?: boolean;
  getConfig: (
    snapshot: BridgeConfigSnapshot,
    opts?: { allowCloseOnly?: boolean }
  ) => NearIntentsFundingConfigAny | null;
  requestQuote?: typeof requestOneClickQuote;
  fetchStatus?: typeof fetchOneClickStatus;
  initiateMidenDeposit?: typeof initiateOneClickMidenDeposit;
  transferStore: {
    add: (row: TRow) => Promise<void>;
    update: (id: string, patch: Partial<TRow>) => Promise<void>;
  };
  markFailedBestEffort: (id: string, err: unknown, updatedAt: number) => Promise<void>;
  getNow?: () => number;
  formatDecimal: (val: BigNumber.Value) => string;
  getNetwork: (snapshot: BridgeConfigSnapshot) => 'testnet' | 'mainnet';
  mapOneClickStatus: (status: string) => TStatus;
  isAmbiguousWithdrawError?: (err: unknown) => boolean;
  venue: {
    fetchSpotClearinghouseState: (user: Address, signal?: AbortSignal) => Promise<SpotClearinghouseState>;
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
      signal?: AbortSignal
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
export function buildNearIntentsAdapterCore<TRow extends NearIntentsCoreRow, TStatus extends string>(
  deps: BuildNearIntentsCoreOptions<TRow, TStatus>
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
  }): OneClickQuoteRequest {
    return {
      amount: toBaseUnits(params.amountUsd, params.originAsset.decimals),
      originAsset: params.originAsset,
      destinationAsset: params.destinationAsset,
      refundTo: params.refundTo,
      recipient: params.recipient,
      deadline: new Date(getNow() + 10 * 60_000).toISOString(),
      slippageTolerance: params.slippageBps
    };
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
    }) {
      const cfg = requireConfig(input.snapshot, false);
      const { midenAsset, hyperAsset } = pickNearPair(cfg, deps.label);
      const request = buildQuoteRequest({
        amountUsd: input.amountUsd,
        originAsset: midenAsset,
        destinationAsset: hyperAsset,
        refundTo: input.accountPublicKey,
        recipient: input.burnerAddress,
        slippageBps: input.slippageBps
      });
      const quote = await requestQuote(cfg, request, false);
      const now = getNow();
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
            faucetId: midenAsset.faucetId!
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
      const req = buildQuoteRequest({
        amountUsd: input.amountUsd,
        originAsset: hyperAsset,
        destinationAsset: midenAsset,
        refundTo: input.burnerAddress,
        recipient: input.accountPublicKey,
        slippageBps: input.slippageBps
      });
      const res = await requestQuote(cfg, req, true);
      const inUsd = new BigNumber(input.amountUsd);
      const outUsd = new BigNumber(res.quote.amountOutFormatted);
      return {
        rail: 'near-intents' as const,
        direction: 'withdraw' as const,
        inputAmountUsd: deps.formatDecimal(inUsd),
        feeUsd: deps.formatDecimal(BigNumber.max(0, inUsd.minus(outUsd))),
        activationFeeUsd: '0',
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
    }) {
      const cfg = requireConfig(input.snapshot, true);
      if (deps.withdrawStrategy === 'spot-first' && !cfg.spotUsdcTokenId) {
        throw new Error(`Spot USDC token ID is required for ${deps.label} NEAR Intents withdrawal`);
      }
      const { midenAsset, hyperAsset } = pickNearPair(cfg, deps.label);
      const network = deps.getNetwork(input.snapshot);
      const request = buildQuoteRequest({
        amountUsd: input.amountUsd,
        originAsset: hyperAsset,
        destinationAsset: midenAsset,
        refundTo: input.burnerAddress,
        recipient: input.accountPublicKey,
        slippageBps: input.slippageBps
      });
      const quote = await requestQuote(cfg, request, false);
      const rawDepositAddress = quote.quote.depositAddress;
      if (!rawDepositAddress || !isAddress(rawDepositAddress, { strict: false })) {
        throw new Error('1Click quote missing HyperCore depositAddress');
      }
      const depositAddress: Address = rawDepositAddress;

      const spotToken =
        deps.withdrawStrategy === 'spot-first' && cfg.spotUsdcTokenId
          ? `USDC:${cfg.spotUsdcTokenId.toLowerCase()}`
          : cfg.spotUsdcTokenId
            ? `USDC:${cfg.spotUsdcTokenId}`
            : 'USDC';
      const lockTimeoutMs = input.credential === undefined ? 90_000 : 15_000;

      return withPerpsMutex(
        `${deps.mutexPrefix}:${input.burnerAddress.toLowerCase()}`,
        async signal => {
          throwIfAborted(signal);
          const requested = new BigNumber(input.amountUsd);
          let spotAvailable: BigNumber;
          if (deps.withdrawStrategy === 'spot-first' && deps.venue.sumAvailableFundingUsd) {
            const avail = await deps.venue.sumAvailableFundingUsd(input.burnerAddress, signal);
            spotAvailable = avail.spotAvailable;
            if (avail.totalAvailable.lt(requested)) {
              throw new Error(`Insufficient HyperCore USDC balance for ${deps.label} withdrawal`);
            }
          } else {
            const spotState = await deps.venue.fetchSpotClearinghouseState(input.burnerAddress, signal);
            const usdcBalance = spotState.balances.find(b => b.coin.toUpperCase() === 'USDC');
            spotAvailable = BigNumber.max(0, new BigNumber(usdcBalance?.total ?? '0').minus(usdcBalance?.hold ?? '0'));
          }

          const deficit = requested.minus(spotAvailable);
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
            amountUsd: deps.formatDecimal(requested),
            feeUsd: deps.formatDecimal(BigNumber.max(0, requested.minus(quote.quote.amountOutFormatted))),
            expectedNetUsd: deps.formatDecimal(quote.quote.amountOutFormatted),
            externalId: quote.correlationId,
            depositAddress,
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
            await deps.venue.spotSend(
              network,
              input.accountPublicKey,
              input.burnerIndex,
              input.burnerAddress,
              depositAddress,
              spotToken,
              deps.formatDecimal(requested),
              input.credential,
              signal
            );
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
      row: { depositAddress?: string; status: TStatus; createdAt: number },
      snapshot: BridgeConfigSnapshot,
      opts?: { closeOnly?: boolean; signal?: AbortSignal }
    ) {
      throwIfAborted(opts?.signal);
      if (!row.depositAddress) return { status: row.status };
      const cfg = deps.getConfig(snapshot, { allowCloseOnly: true });
      if (!cfg) return { status: row.status };
      const pastQuoteDeadline = deps.quoteExpiryMs !== undefined && getNow() - row.createdAt >= deps.quoteExpiryMs;

      let statusRes;
      try {
        statusRes =
          opts?.signal !== undefined || deps.passSignalToFetchStatus
            ? await fetchStatus(cfg, row.depositAddress, undefined, undefined, undefined, opts?.signal)
            : await fetchStatus(cfg, row.depositAddress);
      } catch (err) {
        if (pastQuoteDeadline && isNotFoundStatusError(err)) {
          return {
            status: 'failed' as TStatus,
            errorMessage: 'Transfer expired before deposit reached 1Click address'
          };
        }
        throw err;
      }

      throwIfAborted(opts?.signal);
      if (pastQuoteDeadline && statusRes.status === 'PENDING_DEPOSIT') {
        return {
          status: 'failed' as TStatus,
          errorMessage: 'Transfer expired before deposit reached 1Click address'
        };
      }
      const mappedStatus = deps.mapOneClickStatus(statusRes.status);
      return {
        status: mappedStatus,
        txHash: statusRes.swapDetails?.destinationChainTxHashes?.[0]?.hash,
        errorMessage:
          statusRes.swapDetails?.refundReason ??
          (statusRes.status === 'INCOMPLETE_DEPOSIT' && deps.incompleteDepositMessage
            ? deps.incompleteDepositMessage
            : undefined)
      };
    }
  };
}
