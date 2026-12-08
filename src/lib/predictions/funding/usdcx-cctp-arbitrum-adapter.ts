import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import type { IPredictionsTransfer } from 'lib/miden/db/types';
import {
  buildCctpArbitrumAdapterCore,
  normalizeValidatedCctpConfig,
  type CctpSharedNetworkDeps
} from 'lib/perps/funding/cctp-arbitrum-core';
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
import { selectPredictionsConfig, selectPredictionsRelayConfig } from 'lib/remote-config/values';

import {
  buildDexiePredictionsTransferStore,
  isAmbiguousHyperliquidError,
  markPredictionsTransferFailedBestEffort,
  sumAvailableFundingUsd,
  type PredictionsFundingAdapter,
  type PredictionsFundingPollOptions,
  type PredictionsFundingPollResult,
  type PredictionsTransferStore
} from './adapter';

export const PREDICTIONS_CCTP_MIN_DEPOSIT_USD = 2;
export const PREDICTIONS_CCTP_MIN_WITHDRAW_USD = 2.5;

const HOP3_SWEEP_TIMEOUT_MS = 30 * 60_000;

export interface UsdcxCctpPredictionsArbitrumAdapterDeps extends CctpSharedNetworkDeps {
  venueClient: Pick<
    PredictionVenueClient,
    | 'fetchSpotClearinghouseState'
    | 'fetchClearinghouseState'
    | 'fetchUserNonFundingLedgerUpdates'
    | 'usdClassTransfer'
    | 'withdraw3'
  >;
  signer: PredictionsSignerPort;
  transferStore?: PredictionsTransferStore;
}

function assertValidPredictionsCctpConfig(snapshot: BridgeConfigSnapshot) {
  const predictions = selectPredictionsConfig(snapshot);
  return normalizeValidatedCctpConfig({
    label: 'Predictions',
    isTestnet: Boolean(predictions?.isTestnet),
    cctp: predictions?.funding?.cctp,
    relay: selectPredictionsRelayConfig(snapshot) ?? undefined
  });
}

export function buildUsdcxCctpPredictionsArbitrumAdapter(
  deps: UsdcxCctpPredictionsArbitrumAdapterDeps
): PredictionsFundingAdapter {
  const transferStore = deps.transferStore ?? buildDexiePredictionsTransferStore();
  const getNow = deps.getNow ?? (() => Date.now());

  async function runHop3HyperCoreSweep(
    row: IPredictionsTransfer,
    snapshot: BridgeConfigSnapshot,
    opts?: PredictionsFundingPollOptions
  ): Promise<PredictionsFundingPollResult> {
    const { isTestnet } = assertValidPredictionsCctpConfig(snapshot);
    const network = isTestnet ? 'testnet' : 'mainnet';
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

                const sweepFloorMs = Math.max(row.createdAt, sweepSince - 5_000);
                const updates = await deps.venueClient.fetchUserNonFundingLedgerUpdates(
                  burnerAddr,
                  sweepFloorMs,
                  undefined,
                  signal
                );
                throwIfAborted(signal);
                const alreadySwept = updates.some(entry => {
                  if (entry.delta?.type !== 'usdClassTransfer' || entry.delta.toPerp !== false) return false;
                  if (entry.time < sweepFloorMs) return false;
                  const deltaNum = entry.delta.usdc !== undefined ? Number(entry.delta.usdc) : NaN;
                  if (Number.isFinite(deltaNum) && deltaNum <= PREDICTIONS_DUST_EXPOSURE_USD) return false;
                  return true;
                });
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

  return buildCctpArbitrumAdapterCore<IPredictionsTransfer, PredictionsFundingPollResult>({
    ...deps,
    label: 'Predictions',
    minDepositUsd: PREDICTIONS_CCTP_MIN_DEPOSIT_USD,
    minWithdrawUsd: PREDICTIONS_CCTP_MIN_WITHDRAW_USD,
    activationFeeUsd: PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD,
    withdraw3FeeUsd: PREDICTIONS_WITHDRAW3_FEE_USD,
    relayMutexPrefix: 'predictions-relay',
    depositIdPrefix: 'predictions-cctp-dep',
    relayMutexTimeoutMs: 90_000,
    emitClearSubstage: true,
    assertValidConfig: assertValidPredictionsCctpConfig,
    isDepositAvailable: snapshot => predictionsTradeAvailability(snapshot).state === 'available',
    formatDecimal: formatPredictionsDecimal,
    signBurnerOp: (accountId, burnerIndex, req) => deps.signer.predictionsSignBurnerEvmOp(accountId, burnerIndex, req),
    fetchUserNonFundingLedgerUpdates: (user, startTime, endTime, signal) =>
      deps.venueClient.fetchUserNonFundingLedgerUpdates(user, startTime, endTime, signal),
    transferStore,
    markFailedBestEffort: (id, err, updatedAt) =>
      markPredictionsTransferFailedBestEffort(transferStore, id, err, updatedAt),
    async executeWithdrawCustom(input) {
      const { isTestnet } = assertValidPredictionsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PREDICTIONS_CCTP_MIN_WITHDRAW_USD)) {
        throw new RangeError(`Minimum Arbitrum withdrawal is $${PREDICTIONS_CCTP_MIN_WITHDRAW_USD}`);
      }
      const network = isTestnet ? 'testnet' : 'mainnet';
      const lockTimeoutMs = input.credential === undefined ? 90_000 : 15_000;
      const burnerAddr = input.burnerAddress.toLowerCase() as Address;

      return withPerpsMutex(
        `predictions-relay:${burnerAddr}`,
        relaySignal =>
          withPerpsMutex(
            `predictions-spot:${burnerAddr}`,
            spotSignal =>
              withLinkedSignal(relaySignal, spotSignal, async signal => {
                const active =
                  (await transferStore.listNonTerminalByBurner?.(input.accountPublicKey, input.burnerAddress)) ?? [];
                if (active.length > 0) {
                  throw new Error(
                    'Another Arbitrum CCTP transfer is already active on this burner; wait for it to finish'
                  );
                }

                throwIfAborted(signal);
                const { perpWithdrawable, totalAvailable } = await sumAvailableFundingUsd(
                  deps.venueClient,
                  input.burnerAddress,
                  signal
                );
                if (totalAvailable.lt(gross)) {
                  throw new Error('Insufficient HyperCore USDC balance for Predictions withdrawal');
                }

                throwIfAborted(signal);
                const now = getNow();
                const suffix = Math.random().toString(36).slice(2, 8);
                const transferId = `predictions-cctp-wd-${input.burnerIndex}-${now}-${suffix}`;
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
          ),
        lockTimeoutMs
      );
    },
    async pollCustomSubstage(row, snapshot, opts) {
      if (row.status === 'settling' && row.substage === 'awaiting-hypercore-sweep') {
        return runHop3HyperCoreSweep(row, snapshot, opts);
      }
      return null;
    },
    onRelayJobSucceeded({ mode, closeOnlyRefund, pendingStatus, jobId, txHash, now }) {
      if (!closeOnlyRefund && mode === 'deposit' && (pendingStatus === undefined || pendingStatus === 'settling')) {
        return {
          status: 'settling',
          substage: 'awaiting-hypercore-sweep',
          sweepPendingSince: now,
          externalId: jobId,
          txHash
        };
      }
      return null;
    }
  }) as PredictionsFundingAdapter;
}
