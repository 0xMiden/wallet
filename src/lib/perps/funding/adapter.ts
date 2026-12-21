import type { Address } from 'viem';

import type {
  IPerpsTransfer,
  ITransactionStatus,
  PerpsTransferDirection,
  PerpsTransferRail,
  PerpsTransferStatus,
  PerpsTransferSubstage
} from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { classifyHyperliquidError } from 'lib/perps/errors';
import type { PlatformAuthCredential } from 'lib/platform-auth/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { readMidenTransactionStatus } from './reconciler-core';

export interface PerpsFundingQuote {
  rail: PerpsTransferRail;
  direction: PerpsTransferDirection;
  inputAmountUsd: string;
  feeUsd: string;
  activationFeeUsd: string;
  estimatedNetUsd: string;
  estimatedSeconds: number;
}

export interface PerpsFundingDepositInput {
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

export interface PerpsFundingWithdrawInput {
  snapshot: BridgeConfigSnapshot;
  accountPublicKey: string;
  burnerIndex: number;
  burnerAddress: Address;
  amountUsd: string;
  slippageBps: number;
  credential?: string;
  platformCredential?: PlatformAuthCredential;
}

export interface PerpsFundingExecutionResult {
  transfer: IPerpsTransfer;
}

export interface PerpsFundingPollOptions {
  closeOnly?: boolean;
  signal?: AbortSignal;
}

export interface PerpsFundingPollResult {
  status: PerpsTransferStatus;
  substage?: PerpsTransferSubstage;
  sweepPendingSince?: number;
  clearSubstage?: boolean;
  externalId?: string;
  txHash?: string;
  errorMessage?: string;
}

const TERMINAL_CCTP_STATUSES = new Set<PerpsTransferStatus>(['completed', 'failed', 'refunded', 'restored']);

export interface PerpsTransferStore {
  add: (row: IPerpsTransfer) => Promise<void>;
  update: (id: string, patch: Partial<IPerpsTransfer>) => Promise<void>;
  listNonTerminalByBurner?: (accountId: string, burnerAddress: string) => Promise<IPerpsTransfer[]>;
  getTransactionStatus?: (id: string) => Promise<ITransactionStatus | undefined>;
}

export function buildDexiePerpsTransferStore(): PerpsTransferStore {
  return {
    async add(row) {
      await Repo.perpsTransfers.put(row);
    },
    async update(id, patch) {
      await Repo.perpsTransfers.update(id, patch);
    },
    async listNonTerminalByBurner(accountId, burnerAddress) {
      const normalizedBurner = burnerAddress.toLowerCase();
      return Repo.perpsTransfers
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

export interface PerpsFundingAdapter {
  readonly rail: PerpsTransferRail;
  isAvailable: (snapshot: BridgeConfigSnapshot, direction: PerpsTransferDirection) => boolean;
  getMinWithdrawUsd?: (snapshot: BridgeConfigSnapshot) => number;
  quoteDeposit: (input: PerpsFundingDepositInput) => Promise<PerpsFundingQuote>;
  executeDeposit: (input: PerpsFundingDepositInput) => Promise<PerpsFundingExecutionResult>;
  quoteWithdraw: (input: PerpsFundingWithdrawInput) => Promise<PerpsFundingQuote>;
  executeWithdraw: (input: PerpsFundingWithdrawInput) => Promise<PerpsFundingExecutionResult>;
  pollTransferStatus: (
    row: IPerpsTransfer,
    snapshot: BridgeConfigSnapshot,
    opts?: PerpsFundingPollOptions
  ) => Promise<PerpsFundingPollResult>;
}

export function selectPerpsFundingAdapter(
  adapters: readonly PerpsFundingAdapter[],
  snapshot: BridgeConfigSnapshot,
  direction: PerpsTransferDirection
): PerpsFundingAdapter | null {
  const isTestnet = snapshot.config?.perps?.isTestnet === true || snapshot.network !== 'mainnet';
  const preference: PerpsTransferRail[] = isTestnet ? ['usdcx-cctp', 'near-intents'] : ['near-intents', 'usdcx-cctp'];

  for (const rail of preference) {
    const match = adapters.find(a => a.rail === rail && a.isAvailable(snapshot, direction));
    if (match) return match;
  }
  return null;
}

export function isAmbiguousHyperliquidError(err: unknown): boolean {
  return classifyHyperliquidError(err).code === 'NETWORK';
}

export async function markPerpsTransferFailedBestEffort(
  transferStore: PerpsTransferStore,
  id: string,
  err: unknown,
  updatedAt: number
): Promise<void> {
  try {
    await transferStore.update(id, {
      status: 'failed',
      errorMessage: err instanceof Error ? err.message : String(err),
      updatedAt
    });
  } catch {
    // Best-effort status update; preserve the original dispatch error.
  }
}

/** Wakes the Miden background transaction processor after queuing an outgoing deposit row. */
export async function wakePerpsMidenTransactionProcessor(): Promise<void> {
  try {
    const { isExtension } = await import('lib/platform');
    if (isExtension()) {
      const { requestSWTransactionProcessing } = await import('lib/miden/activity');
      requestSWTransactionProcessing();
      return;
    }
    const [{ startBackgroundTransactionProcessing }, { zustandProvider }, { useWalletStore }, { WalletStatus }] =
      await Promise.all([
        import('lib/miden/activity'),
        import('lib/miden/front/guardian-sync'),
        import('lib/store'),
        import('lib/shared/types')
      ]);
    const walletState = useWalletStore.getState?.();
    if (walletState?.status === WalletStatus.Ready && typeof walletState.signTransaction === 'function') {
      startBackgroundTransactionProcessing(walletState.signTransaction, false, zustandProvider);
    }
  } catch (err) {
    console.warn('[perps] Failed to wake Miden transaction processor:', err);
  }
}
