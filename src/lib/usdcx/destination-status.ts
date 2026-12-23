import { isHash } from 'viem';

import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import {
  type IBridgedSendExtraInputs,
  ITransactionStatus,
  type ITransaction,
  type IUsdcxBurn
} from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { EVM_CHAIN_DEFINITIONS } from 'lib/walletconnect/config';

import { readCircleWithdrawalStatus, readUsdcxWithdrawal } from './withdrawal-status-api';

export function isUsdcxPayoutFailed(burn: IUsdcxBurn | undefined): boolean {
  return burn?.phase === 'confirmed' && burn.withdrawal?.status === 'failed';
}

export function isUsdcxPayoutConfirmed(burn: IUsdcxBurn | undefined): boolean {
  return (
    burn?.phase === 'confirmed' && !isUsdcxPayoutFailed(burn) && (!!burn.payout || !!burn.destinationBalanceConfirmed)
  );
}

export function isUsdcxDestinationPending(burn: IUsdcxBurn): boolean {
  return needsUsdcxDestinationCheck(burn) && !burn.payout;
}

export function needsUsdcxDestinationCheck(burn: IUsdcxBurn): boolean {
  return (
    burn.phase === 'confirmed' &&
    isHash(burn.noteId) &&
    !burn.destinationBalanceConfirmed &&
    !isUsdcxPayoutFailed(burn) &&
    (burn.withdrawal?.status === 'finalized'
      ? !!burn.withdrawal.id && !(burn.withdrawal.hasFinalizedHash && burn.payout?.transactionHash)
      : !burn.payout?.transactionHash || !!burn.withdrawal?.id)
  );
}

export const USDCX_PAYOUT_DELAYED_MS = 7_200_000;

export function isUsdcxPayoutDelayed(
  burn: IUsdcxBurn | undefined,
  settledAtMs: number | undefined,
  now = Date.now(),
  restoredFromBackup = false
): boolean {
  if (restoredFromBackup || !burn || !isUsdcxDestinationPending(burn)) return false;
  const since = burn.confirmedAt ?? settledAtMs;
  return since !== undefined && now - since >= USDCX_PAYOUT_DELAYED_MS;
}

/**
 * True for a row whose burn this wallet follows. A private bridge (`private-usdcx`) has a burn after its release, and
 * is followed also on a restored wallet, because the record in its backup is all that the user has of that money.
 */
function followsBurn(row: Pick<ITransaction, 'type' | 'status' | 'extraInputs' | 'restoredFromBackup'>): boolean {
  if (row.type !== 'bridged-send') return false;
  const extra: IBridgedSendExtraInputs | undefined = row.extraInputs;
  switch (extra?.provider) {
    case 'private-usdcx':
      // The burn is on the row only after the release, whatever the status of a restored row is.
      return true;
    case 'usdcx':
      return row.status === ITransactionStatus.Completed && !row.restoredFromBackup;
    default:
      return false;
  }
}

/** Record the status of the latest Circle withdrawal for this burn. */
export async function pollUsdcxDestination(tx: ITransaction): Promise<void> {
  const extra = tx.extraInputs;
  const burn = extra?.usdcxBurn;
  const amount = tx.amount;
  if (!followsBurn(tx) || !burn || !needsUsdcxDestinationCheck(burn) || !amount || amount <= 0n) {
    return;
  }

  const chainId = extra.destinationNetwork;
  const destinationChain = EVM_CHAIN_DEFINITIONS.find(chain => chain.id === chainId);
  if (!destinationChain) return;
  const legacyNetwork = destinationChain.testnet ? 'testnet' : 'mainnet';
  const currentNetwork = getEffectiveNetworkName();
  const network = burn.sourceNetwork ?? extra.bridgeOperation?.walletScope?.network ?? tx.badgeNetwork ?? legacyNetwork;
  if (network !== currentNetwork || (network !== 'mainnet' && network !== 'testnet')) return;

  const attempt = burn.withdrawal;
  const lookup =
    attempt?.id && attempt.revision !== undefined && (burn.payout?.transactionHash || attempt.status === 'finalized')
      ? { id: attempt.id, revision: attempt.revision }
      : await readUsdcxWithdrawal(network, burn.noteId);
  if (!lookup) return;

  const rows = Repo.transactions.where({ id: tx.id });
  const updateBurn = (row: ITransaction, change: (previous: IUsdcxBurn) => IUsdcxBurn | undefined) => {
    const current = row.extraInputs;
    const previous = current?.usdcxBurn;
    if (
      getEffectiveNetworkName() !== network ||
      !followsBurn(row) ||
      current?.provider !== extra.provider ||
      current.destinationNetwork !== extra.destinationNetwork ||
      current.destinationAddress !== extra.destinationAddress ||
      row.amount !== amount ||
      !previous ||
      previous.noteId !== burn.noteId ||
      previous.sourceNetwork !== burn.sourceNetwork ||
      !needsUsdcxDestinationCheck(previous)
    ) {
      return;
    }
    const next = change(previous);
    if (next) row.extraInputs = { ...current, usdcxBurn: next };
  };

  let currentLookup = false;
  let receiptChanged = false;
  await rows.modify(row =>
    updateBurn(row, previous => {
      const saved = previous.withdrawal;
      if (saved?.revision !== undefined && saved.revision > lookup.revision) return;
      if (saved?.status === 'finalized' && saved.revision !== lookup.revision) return;
      if (saved && saved.revision === lookup.revision && saved.id !== lookup.id) return;
      if (saved?.status === 'expired' && (!lookup.id || lookup.id === saved.id)) {
        return lookup.revision > saved.revision
          ? { ...previous, withdrawal: { ...saved, revision: lookup.revision } }
          : undefined;
      }
      currentLookup = true;
      if (saved?.revision === lookup.revision) return;
      const payout = saved?.id === lookup.id ? previous.payout : undefined;
      receiptChanged = previous.payout !== payout;
      return { ...previous, withdrawal: lookup, payout };
    })
  );
  if (receiptChanged) signalTransactionCompleted();
  if (!currentLookup || !lookup.id) return;

  const result = await readCircleWithdrawalStatus(network, burn.noteId, lookup.id);
  if (!result) return;

  receiptChanged = false;
  await rows.modify(row =>
    updateBurn(row, previous => {
      const saved = previous.withdrawal;
      if (!saved?.id || saved.revision !== lookup.revision || saved.id !== lookup.id || saved.status === 'expired') {
        return;
      }
      const { status, transactionHash } = result;
      if (saved.status === 'finalized' && status !== 'finalized') return;
      if (status === 'failed' || status === 'expired') {
        receiptChanged = status === 'failed' || !!previous.payout;
        return { ...previous, withdrawal: { ...saved, status }, payout: undefined };
      }
      const payout =
        transactionHash && transactionHash !== previous.payout?.transactionHash
          ? { transactionHash }
          : (previous.payout ?? {});
      receiptChanged = previous.payout !== payout;
      const withdrawal =
        status === 'finalized' && (saved.status !== 'finalized' || transactionHash)
          ? { ...saved, status, hasFinalizedHash: !!transactionHash }
          : saved;
      if (!receiptChanged && withdrawal === saved) return;
      return { ...previous, withdrawal, payout };
    })
  );
  if (receiptChanged) signalTransactionCompleted();
}
