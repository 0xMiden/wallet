import BigNumber from 'bignumber.js';
import { formatUnits, parseUnits, type Address } from 'viem';

import type { IPerpsTransfer } from 'lib/miden/db/types';
import { PERPS_DUST_EXPOSURE_USD, PERPS_HYPERCORE_ACTIVATION_FEE_USD, PERPS_WITHDRAW3_FEE_USD } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { throwIfAborted, withPerpsMutex } from 'lib/perps/lock';
import { formatPerpsDecimal } from 'lib/perps/precision';
import type { PerpsSignerPort } from 'lib/perps/signing';
import { perpsTradeAvailability } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectPerpsConfig, selectPerpsRelayConfig } from 'lib/remote-config/values';

import {
  buildDexiePerpsTransferStore,
  isAmbiguousHyperliquidError,
  markPerpsTransferFailedBestEffort,
  wakePerpsMidenTransactionProcessor,
  type PerpsFundingAdapter,
  type PerpsFundingPollResult,
  type PerpsTransferStore
} from './adapter';
import {
  buildCctpArbitrumAdapterCore,
  CIRCLE_ARBITRUM_SEPOLIA_USDC_CORE,
  HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2_CORE,
  MIN_CCTP_BURN_UNITS,
  normalizeValidatedCctpConfig,
  PERPS_CCTP_RELAY_MUTEX_TIMEOUT_MS,
  quoteXReserveDepositExit,
  type CctpSharedNetworkDeps,
  type QuoteXReserveDepositExitParams
} from './cctp-arbitrum-core';
import { hasMatchingHyperCoreDepositLedgerUpdate, resolveHyperCoreLedgerStartMs } from './hypercore-ledger';

export const HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2: Address = HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2_CORE;
export const CIRCLE_ARBITRUM_SEPOLIA_USDC: Address = CIRCLE_ARBITRUM_SEPOLIA_USDC_CORE;

export const PERPS_CCTP_MIN_DEPOSIT_USD = 2;
export const PERPS_CCTP_MIN_WITHDRAW_USD = 2.5;
const HOP3_CREDIT_TIMEOUT_MS = 30 * 60_000;
export { PERPS_CCTP_RELAY_MUTEX_TIMEOUT_MS, quoteXReserveDepositExit, type QuoteXReserveDepositExitParams };

export interface UsdcxCctpArbitrumAdapterDeps extends CctpSharedNetworkDeps {
  exchangeClient: PerpsExchangeClient;
  infoClient?: PerpsInfoClient;
  signer: PerpsSignerPort;
  transferStore?: PerpsTransferStore;
}

function assertValidPerpsCctpConfig(snapshot: BridgeConfigSnapshot) {
  const perps = selectPerpsConfig(snapshot);
  return normalizeValidatedCctpConfig({
    label: 'Perps',
    isTestnet: Boolean(perps?.isTestnet),
    cctp: perps?.funding?.cctp,
    relay: selectPerpsRelayConfig(snapshot) ?? undefined
  });
}

export function buildUsdcxCctpArbitrumAdapter(deps: UsdcxCctpArbitrumAdapterDeps): PerpsFundingAdapter {
  const transferStore = deps.transferStore ?? buildDexiePerpsTransferStore();
  const getNow = deps.getNow ?? (() => Date.now());
  const hasHyperCoreCreditCheck =
    typeof deps.infoClient?.fetchUserNonFundingLedgerUpdates === 'function' &&
    typeof deps.infoClient?.fetchSpotClearinghouseState === 'function';

  return buildCctpArbitrumAdapterCore<IPerpsTransfer, PerpsFundingPollResult>({
    ...deps,
    wakeTransactionProcessor: deps.wakeTransactionProcessor ?? wakePerpsMidenTransactionProcessor,
    label: 'Perps',
    minDepositUsd: PERPS_CCTP_MIN_DEPOSIT_USD,
    minWithdrawUsd: PERPS_CCTP_MIN_WITHDRAW_USD,
    activationFeeUsd: PERPS_HYPERCORE_ACTIVATION_FEE_USD,
    withdraw3FeeUsd: PERPS_WITHDRAW3_FEE_USD,
    relayMutexPrefix: 'perps-relay',
    depositIdPrefix: 'perps-cctp-dep',
    emitClearSubstage: hasHyperCoreCreditCheck,
    assertValidConfig: assertValidPerpsCctpConfig,
    isDepositAvailable: snapshot => perpsTradeAvailability(snapshot).state === 'available',
    formatDecimal: formatPerpsDecimal,
    signBurnerOp: (accountId, burnerIndex, req) => deps.signer.perpsSignBurnerEvmOp(accountId, burnerIndex, req),
    fetchUserNonFundingLedgerUpdates: deps.infoClient
      ? (user, startTime, endTime, signal) =>
          deps.infoClient!.fetchUserNonFundingLedgerUpdates(user, startTime, endTime, signal)
      : undefined,
    transferStore,
    markFailedBestEffort: (id, err, updatedAt) => markPerpsTransferFailedBestEffort(transferStore, id, err, updatedAt),
    ...(hasHyperCoreCreditCheck
      ? {
          async pollCustomSubstage(row, _snapshot, opts) {
            if (row.status === 'settling' && row.substage === 'awaiting-hypercore-credit') {
              const signal = opts?.signal;
              throwIfAborted(signal);
              const burnerAddr = row.burnerAddress.toLowerCase() as Address;
              const creditSince = row.sweepPendingSince ?? row.updatedAt ?? row.createdAt;
              const startMs = resolveHyperCoreLedgerStartMs(row);
              const updates = await deps.infoClient!.fetchUserNonFundingLedgerUpdates(
                burnerAddr,
                startMs,
                undefined,
                signal
              );
              throwIfAborted(signal);
              const credited = hasMatchingHyperCoreDepositLedgerUpdate(updates, row, {
                mode: 'perp-credit',
                dustUsd: PERPS_DUST_EXPOSURE_USD
              });
              if (credited) {
                return { status: 'completed', clearSubstage: true };
              }
              if (getNow() - creditSince >= HOP3_CREDIT_TIMEOUT_MS) {
                return {
                  status: 'failed',
                  substage: 'awaiting-hypercore-credit',
                  errorMessage: 'HyperCore credit timed out after 30 minutes'
                };
              }
              return {
                status: 'settling',
                substage: 'awaiting-hypercore-credit',
                sweepPendingSince: creditSince
              };
            }
            return null;
          },
          onRelayJobSucceeded({ mode, closeOnlyRefund, pendingStatus, jobId, txHash, now }) {
            if (
              !closeOnlyRefund &&
              mode === 'deposit' &&
              (pendingStatus === undefined || pendingStatus === 'settling')
            ) {
              return {
                status: 'settling',
                substage: 'awaiting-hypercore-credit',
                sweepPendingSince: now,
                externalId: jobId,
                txHash
              };
            }
            return null;
          }
        }
      : {}),
    async executeWithdrawCustom(input, ctx) {
      const { isTestnet, cctp, relay, relayChain } = assertValidPerpsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PERPS_CCTP_MIN_WITHDRAW_USD)) {
        throw new RangeError(`Minimum Arbitrum withdrawal is $${PERPS_CCTP_MIN_WITHDRAW_USD}`);
      }
      return withPerpsMutex(
        `perps-relay:${input.burnerAddress.toLowerCase()}`,
        async signal => {
          const active = await ctx.listNonTerminalWithAbort(input.accountPublicKey, input.burnerAddress, signal);
          if (active.length > 0) {
            throw new Error('Another Arbitrum CCTP transfer is already active on this burner; wait for it to finish');
          }
          throwIfAborted(signal);
          const expectedNetUsd = BigNumber.max(0, gross.minus(PERPS_WITHDRAW3_FEE_USD));
          const expectedNetUnits = parseUnits(
            formatPerpsDecimal(expectedNetUsd.decimalPlaces(6, BigNumber.ROUND_DOWN)),
            6
          );
          const hop2FeeUnits = await ctx.estimateWithdrawHop2FeeUnits(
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
          const network = isTestnet ? 'testnet' : 'mainnet';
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
            await (input.platformCredential !== undefined
              ? deps.exchangeClient.withdraw3(
                  network,
                  input.accountPublicKey,
                  input.burnerIndex,
                  input.burnerAddress,
                  input.burnerAddress,
                  formatPerpsDecimal(gross),
                  input.credential,
                  signal,
                  input.platformCredential
                )
              : deps.exchangeClient.withdraw3(
                  network,
                  input.accountPublicKey,
                  input.burnerIndex,
                  input.burnerAddress,
                  input.burnerAddress,
                  formatPerpsDecimal(gross),
                  input.credential,
                  signal
                ));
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
        input.credential === undefined && input.platformCredential === undefined ? 90_000 : 15_000
      );
    }
  });
}
