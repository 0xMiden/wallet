import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import type { IPerpsTransfer } from 'lib/miden/db/types';
import { PERPS_HYPERCORE_ACTIVATION_FEE_USD, PERPS_WITHDRAW3_FEE_USD } from 'lib/perps/config';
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
  type PerpsFundingAdapter,
  type PerpsFundingPollResult,
  type PerpsTransferStore
} from './adapter';
import {
  buildCctpArbitrumAdapterCore,
  CIRCLE_ARBITRUM_SEPOLIA_USDC_CORE,
  HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2_CORE,
  normalizeValidatedCctpConfig,
  type CctpSharedNetworkDeps
} from './cctp-arbitrum-core';

export const HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2: Address = HYPERLIQUID_TESTNET_ARBITRUM_SEPOLIA_USDC2_CORE;
export const CIRCLE_ARBITRUM_SEPOLIA_USDC: Address = CIRCLE_ARBITRUM_SEPOLIA_USDC_CORE;

export const PERPS_CCTP_MIN_DEPOSIT_USD = 2;
export const PERPS_CCTP_MIN_WITHDRAW_USD = 2.5;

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

  return buildCctpArbitrumAdapterCore<IPerpsTransfer, PerpsFundingPollResult>({
    ...deps,
    label: 'Perps',
    minDepositUsd: PERPS_CCTP_MIN_DEPOSIT_USD,
    minWithdrawUsd: PERPS_CCTP_MIN_WITHDRAW_USD,
    activationFeeUsd: PERPS_HYPERCORE_ACTIVATION_FEE_USD,
    withdraw3FeeUsd: PERPS_WITHDRAW3_FEE_USD,
    relayMutexPrefix: 'perps-relay',
    depositIdPrefix: 'perps-cctp-dep',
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
    async executeWithdrawCustom(input) {
      const cfg = assertValidPerpsCctpConfig(input.snapshot);
      const gross = new BigNumber(input.amountUsd);
      if (!gross.isFinite() || gross.lt(PERPS_CCTP_MIN_WITHDRAW_USD)) {
        throw new RangeError(`Minimum Arbitrum withdrawal is $${PERPS_CCTP_MIN_WITHDRAW_USD}`);
      }
      return withPerpsMutex(
        `perps-relay:${input.burnerAddress.toLowerCase()}`,
        async signal => {
          const active =
            (await transferStore.listNonTerminalByBurner?.(input.accountPublicKey, input.burnerAddress)) ?? [];
          if (active.length > 0) {
            throw new Error('Another Arbitrum CCTP transfer is already active on this burner; wait for it to finish');
          }
          throwIfAborted(signal);
          const network = cfg.isTestnet ? 'testnet' : 'mainnet';
          const now = getNow();
          const suffix = Math.random().toString(36).slice(2, 8);
          const transferId = `perps-cctp-wd-${input.burnerIndex}-${now}-${suffix}`;
          const pendingRow: IPerpsTransfer = {
            id: transferId,
            accountId: input.accountPublicKey,
            burnerIndex: input.burnerIndex,
            burnerAddress: input.burnerAddress,
            direction: 'withdraw',
            rail: 'usdcx-cctp',
            status: 'pending',
            amountUsd: formatPerpsDecimal(gross),
            feeUsd: formatPerpsDecimal(PERPS_WITHDRAW3_FEE_USD),
            expectedNetUsd: formatPerpsDecimal(BigNumber.max(0, gross.minus(PERPS_WITHDRAW3_FEE_USD))),
            createdAt: now,
            updatedAt: now
          };
          await transferStore.add(pendingRow);

          let withdrawStarted = false;
          try {
            throwIfAborted(signal);
            withdrawStarted = true;
            await deps.exchangeClient.withdraw3(
              network,
              input.accountPublicKey,
              input.burnerIndex,
              input.burnerAddress,
              input.burnerAddress,
              formatPerpsDecimal(gross),
              input.credential,
              signal
            );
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
        input.credential === undefined ? 90_000 : 15_000
      );
    }
  }) as PerpsFundingAdapter;
}
