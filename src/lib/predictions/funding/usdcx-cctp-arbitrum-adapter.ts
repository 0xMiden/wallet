import BigNumber from 'bignumber.js';
import { formatUnits, parseUnits, type Address } from 'viem';

import type { IPredictionsTransfer } from 'lib/miden/db/types';
import { wakePerpsMidenTransactionProcessor } from 'lib/perps/funding/adapter';
import {
  buildCctpArbitrumAdapterCore,
  MIN_CCTP_BURN_UNITS,
  normalizeValidatedCctpConfig,
  type CctpSharedNetworkDeps
} from 'lib/perps/funding/cctp-arbitrum-core';
import {
  hasMatchingHyperCoreDepositLedgerUpdate,
  resolveHyperCoreLedgerStartMs
} from 'lib/perps/funding/hypercore-ledger';
import { throwIfAborted, withLinkedSignal, withPerpsMutex } from 'lib/perps/lock';
import { getStorageProvider, type StorageProvider } from 'lib/platform/storage-adapter';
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
const MOVED_PERP_DEFICIT_STORAGE_KEY = 'predictions_cctp_moved_perp_deficit_v1';
const MOVED_PERP_DEFICIT_MUTEX_KEY = 'predictions-cctp-moved-deficit';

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
  storage?: StorageProvider;
  readRelayAccountFn?: CctpSharedNetworkDeps['fetchRelayAccount'];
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
  const storage = deps.storage ?? getStorageProvider();
  const getNow = deps.getNow ?? (() => Date.now());
  const movedPerpDeficitMemory = new Map<string, string>();

  async function readMovedPerpDeficitMap(): Promise<Record<string, string>> {
    try {
      const res = await storage.get([MOVED_PERP_DEFICIT_STORAGE_KEY]);
      const raw = res?.[MOVED_PERP_DEFICIT_STORAGE_KEY];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {};
      }
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === 'string') {
          out[key] = value;
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  async function saveMovedPerpDeficit(transferId: string, amountUsd: string): Promise<void> {
    movedPerpDeficitMemory.set(transferId, amountUsd);
    await withPerpsMutex(MOVED_PERP_DEFICIT_MUTEX_KEY, async () => {
      try {
        const current = await readMovedPerpDeficitMap();
        current[transferId] = amountUsd;
        await storage.set({ [MOVED_PERP_DEFICIT_STORAGE_KEY]: current });
      } catch {
        // Best-effort persistence; in-memory mirror remains populated.
      }
    });
  }

  async function readMovedPerpDeficit(transferId: string): Promise<string | undefined> {
    const stored = await readMovedPerpDeficitMap();
    if (Object.prototype.hasOwnProperty.call(stored, transferId)) {
      return stored[transferId];
    }
    return movedPerpDeficitMemory.get(transferId);
  }

  async function clearMovedPerpDeficit(transferId: string): Promise<void> {
    movedPerpDeficitMemory.delete(transferId);
    await withPerpsMutex(MOVED_PERP_DEFICIT_MUTEX_KEY, async () => {
      try {
        const current = await readMovedPerpDeficitMap();
        if (!Object.prototype.hasOwnProperty.call(current, transferId)) return;
        delete current[transferId];
        await storage.set({ [MOVED_PERP_DEFICIT_STORAGE_KEY]: current });
      } catch {
        // Best-effort cleanup.
      }
    });
  }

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

                const startMs = resolveHyperCoreLedgerStartMs(row);
                const updates = await deps.venueClient.fetchUserNonFundingLedgerUpdates(
                  burnerAddr,
                  startMs,
                  undefined,
                  signal
                );
                throwIfAborted(signal);
                const alreadySwept = hasMatchingHyperCoreDepositLedgerUpdate(updates, row, {
                  mode: 'spot-sweep',
                  dustUsd: PREDICTIONS_DUST_EXPOSURE_USD
                });
                if (alreadySwept) {
                  return { status: 'completed', clearSubstage: true };
                }

                if (getNow() - sweepSince >= HOP3_SWEEP_TIMEOUT_MS) {
                  return {
                    status: 'failed',
                    substage: 'awaiting-hypercore-sweep',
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

  const core = buildCctpArbitrumAdapterCore<IPredictionsTransfer, PredictionsFundingPollResult>({
    ...deps,
    wakeTransactionProcessor: deps.wakeTransactionProcessor ?? wakePerpsMidenTransactionProcessor,
    fetchRelayAccount: deps.fetchRelayAccount ?? deps.readRelayAccountFn,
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
    async executeWithdrawCustom(input, ctx) {
      const { isTestnet, cctp, relay, relayChain } = assertValidPredictionsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PREDICTIONS_CCTP_MIN_WITHDRAW_USD)) {
        throw new RangeError(`Minimum Arbitrum withdrawal is $${PREDICTIONS_CCTP_MIN_WITHDRAW_USD}`);
      }
      const network = isTestnet ? 'testnet' : 'mainnet';
      const lockTimeoutMs = input.credential === undefined && input.platformCredential === undefined ? 90_000 : 15_000;
      const burnerAddr = input.burnerAddress.toLowerCase() as Address;

      return withPerpsMutex(
        `predictions-relay:${burnerAddr}`,
        relaySignal =>
          withPerpsMutex(
            `predictions-spot:${burnerAddr}`,
            spotSignal =>
              withLinkedSignal(relaySignal, spotSignal, async signal => {
                const active = await ctx.listNonTerminalWithAbort(input.accountPublicKey, input.burnerAddress, signal);
                if (active.length > 0) {
                  throw new Error(
                    'Another Arbitrum CCTP transfer is already active on this burner; wait for it to finish'
                  );
                }

                throwIfAborted(signal);
                const expectedNetUsd = BigNumber.max(0, gross.minus(PREDICTIONS_WITHDRAW3_FEE_USD));
                const expectedNetUnits = parseUnits(
                  formatPredictionsDecimal(expectedNetUsd.decimalPlaces(6, BigNumber.ROUND_DOWN)),
                  6
                );
                const hop2FeeUnits = await ctx.estimateWithdrawHop2FeeUnits(
                  input.snapshot,
                  cctp,
                  relay,
                  relayChain,
                  input.accountPublicKey,
                  burnerAddr,
                  expectedNetUnits,
                  signal
                );
                throwIfAborted(signal);
                if (expectedNetUnits <= hop2FeeUnits || expectedNetUnits - hop2FeeUnits < MIN_CCTP_BURN_UNITS) {
                  throw new RangeError('Arbitrum CCTP and relay fees leave less than the 1 USDC minimum bridge payout');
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
                const totalFeeUsd = new BigNumber(PREDICTIONS_WITHDRAW3_FEE_USD).plus(formatUnits(hop2FeeUnits, 6));
                const pendingRow: IPredictionsTransfer = {
                  id: transferId,
                  accountId: input.accountPublicKey,
                  burnerIndex: input.burnerIndex,
                  burnerAddress: input.burnerAddress,
                  direction: 'withdraw',
                  rail: 'usdcx-cctp',
                  status: 'pending',
                  amountUsd: formatPredictionsDecimal(gross),
                  feeUsd: formatPredictionsDecimal(totalFeeUsd),
                  expectedNetUsd: formatPredictionsDecimal(expectedNetUsd),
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
                    const movedUsd = formatPredictionsDecimal(perpDeficit);
                    await deps.venueClient.usdClassTransfer(
                      network,
                      input.accountPublicKey,
                      input.burnerIndex,
                      input.burnerAddress,
                      movedUsd,
                      true,
                      signal
                    );
                    movedDeficit = true;
                    await saveMovedPerpDeficit(transferId, movedUsd);
                  }

                  throwIfAborted(signal);
                  withdrawStarted = true;
                  await (input.platformCredential !== undefined
                    ? deps.venueClient.withdraw3(
                        network,
                        input.accountPublicKey,
                        input.burnerIndex,
                        input.burnerAddress,
                        formatPredictionsDecimal(gross),
                        input.credential,
                        signal,
                        input.platformCredential
                      )
                    : deps.venueClient.withdraw3(
                        network,
                        input.accountPublicKey,
                        input.burnerIndex,
                        input.burnerAddress,
                        formatPredictionsDecimal(gross),
                        input.credential,
                        signal
                      ));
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
                      await clearMovedPerpDeficit(transferId);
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
                if (movedDeficit) {
                  await clearMovedPerpDeficit(transferId);
                }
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
  });

  async function rollbackPendingMovedDeficit(
    row: IPredictionsTransfer,
    snapshot: BridgeConfigSnapshot,
    opts?: PredictionsFundingPollOptions
  ): Promise<void> {
    const movedStr = await readMovedPerpDeficit(row.id);
    if (!movedStr) return;
    const movedBn = new BigNumber(movedStr);
    if (!movedBn.isFinite() || movedBn.lte(0)) {
      await clearMovedPerpDeficit(row.id);
      return;
    }
    if (opts?.closeOnly === true) {
      return;
    }

    const { isTestnet } = assertValidPredictionsCctpConfig(snapshot);
    const network = isTestnet ? 'testnet' : 'mainnet';
    const burnerAddr = row.burnerAddress.toLowerCase() as Address;
    const outerSignal = opts?.signal;
    throwIfAborted(outerSignal);

    await withPerpsMutex(
      `predictions-relay:${burnerAddr}`,
      relayLockSignal =>
        withLinkedSignal(outerSignal, relayLockSignal, relaySignal =>
          withPerpsMutex(
            `predictions-spot:${burnerAddr}`,
            spotLockSignal =>
              withLinkedSignal(relaySignal, spotLockSignal, async signal => {
                throwIfAborted(signal);
                const latestMovedStr = await readMovedPerpDeficit(row.id);
                if (!latestMovedStr) return;
                const ch = await deps.venueClient.fetchClearinghouseState(burnerAddr, signal);
                const perpWithdrawable = BigNumber.max(0, new BigNumber(ch.withdrawable ?? '0'));
                const rollbackAmount = BigNumber.min(new BigNumber(latestMovedStr), perpWithdrawable);
                if (rollbackAmount.gt(0)) {
                  await deps.venueClient.usdClassTransfer(
                    network,
                    row.accountId,
                    row.burnerIndex,
                    burnerAddr,
                    formatPredictionsDecimal(rollbackAmount),
                    false,
                    signal
                  );
                }
                await clearMovedPerpDeficit(row.id);
              }),
            90_000
          )
        ),
      90_000
    );
  }

  return {
    ...core,
    async pollTransferStatus(row, snapshot, opts) {
      const result = await core.pollTransferStatus(row, snapshot, opts);
      if (row.direction === 'withdraw' && row.status === 'pending') {
        if (result.status === 'failed') {
          await rollbackPendingMovedDeficit(row, snapshot, opts);
        } else if (result.status !== 'pending') {
          await clearMovedPerpDeficit(row.id);
        }
      }
      return result;
    }
  } as PredictionsFundingAdapter;
}
