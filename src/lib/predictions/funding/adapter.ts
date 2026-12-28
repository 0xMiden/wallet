import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import type {
  IPredictionsTransfer,
  ITransactionStatus,
  PredictionsTransferDirection,
  PredictionsTransferRail,
  PredictionsTransferStatus,
  PredictionsTransferSubstage
} from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { isAmbiguousHyperliquidError as isAmbiguousPerpsHyperliquidError } from 'lib/perps/funding/adapter';
import { readMidenTransactionStatus } from 'lib/perps/funding/reconciler-core';
import type { PlatformAuthCredential } from 'lib/platform-auth/types';
import { classifyPredictionsError, PredictionsError } from 'lib/predictions/errors';
import type { PredictionVenueClient } from 'lib/predictions/venue';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

export function isAmbiguousHyperliquidError(err: unknown): boolean {
  if (err instanceof PredictionsError) {
    return err.code === 'NETWORK' || err.code === 'RATE_LIMITED';
  }
  const classified = classifyPredictionsError(err);
  return classified.code === 'NETWORK' || classified.code === 'RATE_LIMITED' || isAmbiguousPerpsHyperliquidError(err);
}

export interface PredictionsFundingQuote {
  rail: PredictionsTransferRail;
  direction: PredictionsTransferDirection;
  inputAmountUsd: string;
  feeUsd: string;
  activationFeeUsd: string;
  estimatedNetUsd: string;
  estimatedSeconds: number;
}

export interface PredictionsFundingDepositInput {
  snapshot: BridgeConfigSnapshot;
  accountPublicKey: string;
  burnerIndex: number;
  burnerAddress: Address;
  burnerActivated: boolean;
  amountUsd: string;
  slippageBps: number;
  credential?: string;
  returnPath?: string;
}

export interface PredictionsFundingWithdrawInput {
  snapshot: BridgeConfigSnapshot;
  accountPublicKey: string;
  burnerIndex: number;
  burnerAddress: Address;
  amountUsd: string;
  slippageBps: number;
  credential?: string;
  platformCredential?: PlatformAuthCredential;
}

export interface PredictionsFundingExecutionResult {
  transfer: IPredictionsTransfer;
}

export interface PredictionsFundingPollOptions {
  closeOnly?: boolean;
  signal?: AbortSignal;
}

export interface PredictionsFundingPollResult {
  status: PredictionsTransferStatus;
  substage?: PredictionsTransferSubstage;
  sweepPendingSince?: number;
  clearSubstage?: boolean;
  externalId?: string;
  txHash?: string;
  errorMessage?: string;
}

const TERMINAL_CCTP_STATUSES = new Set<PredictionsTransferStatus>(['completed', 'failed', 'refunded', 'restored']);

export interface PredictionsTransferStore {
  add: (row: IPredictionsTransfer) => Promise<void>;
  update: (id: string, patch: Partial<IPredictionsTransfer>) => Promise<void>;
  listNonTerminalByBurner?: (accountId: string, burnerAddress: string) => Promise<IPredictionsTransfer[]>;
  getTransactionStatus?: (id: string) => Promise<ITransactionStatus | undefined>;
}

export function buildDexiePredictionsTransferStore(): PredictionsTransferStore {
  return {
    async add(row) {
      await Repo.predictionsTransfers.put(row);
    },
    async update(id, patch) {
      await Repo.predictionsTransfers.update(id, patch);
    },
    async listNonTerminalByBurner(accountId, burnerAddress) {
      const normalizedBurner = burnerAddress.toLowerCase();
      return Repo.predictionsTransfers
        .filter(
          row =>
            row.accountId === accountId &&
            row.burnerAddress.toLowerCase() === normalizedBurner &&
            row.rail === 'usdcx-cctp' &&
            !TERMINAL_CCTP_STATUSES.has(row.status) &&
            row.restoredFromBackup !== true
        )
        .toArray();
    },
    getTransactionStatus: readMidenTransactionStatus
  };
}

export async function sumAvailableFundingUsd(
  venueClient: Pick<PredictionVenueClient, 'fetchSpotClearinghouseState' | 'fetchClearinghouseState'>,
  burnerAddress: Address,
  signal?: AbortSignal
): Promise<{
  spotAvailable: BigNumber;
  perpWithdrawable: BigNumber;
  totalAvailable: BigNumber;
}> {
  const [spotState, clearinghouse] = await Promise.all([
    venueClient.fetchSpotClearinghouseState(burnerAddress, signal),
    venueClient.fetchClearinghouseState(burnerAddress, signal)
  ]);
  const usdcBalance = spotState.balances.find(b => b.coin.toUpperCase() === 'USDC');
  const spotAvailable = BigNumber.max(0, new BigNumber(usdcBalance?.total ?? '0').minus(usdcBalance?.hold ?? '0'));
  const perpWithdrawable = BigNumber.max(0, new BigNumber(clearinghouse.withdrawable ?? '0'));
  return {
    spotAvailable,
    perpWithdrawable,
    totalAvailable: spotAvailable.plus(perpWithdrawable)
  };
}

export async function markPredictionsTransferFailedBestEffort(
  store: PredictionsTransferStore,
  id: string,
  err: unknown,
  updatedAt = Date.now()
): Promise<void> {
  try {
    const errorMessage = err instanceof Error ? err.message : String(err ?? 'Transfer failed');
    await store.update(id, {
      status: 'failed',
      errorMessage,
      substage: undefined,
      sweepPendingSince: undefined,
      updatedAt
    });
  } catch {
    // Ignore storage cleanup error after transfer rejection
  }
}

export interface PredictionsFundingAdapter {
  readonly rail: PredictionsTransferRail;
  isAvailable: (snapshot: BridgeConfigSnapshot, direction: PredictionsTransferDirection) => boolean;
  getMinWithdrawUsd?: (snapshot: BridgeConfigSnapshot) => number;
  quoteDeposit: (input: PredictionsFundingDepositInput) => Promise<PredictionsFundingQuote>;
  executeDeposit: (input: PredictionsFundingDepositInput) => Promise<PredictionsFundingExecutionResult>;
  quoteWithdraw: (input: PredictionsFundingWithdrawInput) => Promise<PredictionsFundingQuote>;
  executeWithdraw: (input: PredictionsFundingWithdrawInput) => Promise<PredictionsFundingExecutionResult>;
  pollTransferStatus: (
    row: IPredictionsTransfer,
    snapshot: BridgeConfigSnapshot,
    opts?: PredictionsFundingPollOptions
  ) => Promise<PredictionsFundingPollResult>;
}
