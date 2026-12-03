import { isHash } from 'viem';

import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import { ITransactionStatus, type ITransaction, type IUsdcxBurn } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { EVM_CHAIN_DEFINITIONS } from 'lib/walletconnect/config';

import { readCircleWithdrawalStatus, readUsdcxWithdrawal } from './withdrawal-status-api';

export function isUsdcxPayoutConfirmed(burn: IUsdcxBurn | undefined): boolean {
  return burn?.phase === 'confirmed' && (!!burn.payout || !!burn.destinationBalanceConfirmed);
}

export function isUsdcxDestinationPending(burn: IUsdcxBurn): boolean {
  return needsUsdcxDestinationCheck(burn) && !burn.payout;
}

export function needsUsdcxDestinationCheck(burn: IUsdcxBurn): boolean {
  return (
    burn.phase === 'confirmed' &&
    isHash(burn.noteId) &&
    !burn.destinationBalanceConfirmed &&
    burn.withdrawal?.status !== 'finalized' &&
    burn.withdrawal?.status !== 'failed' &&
    (!burn.payout?.transactionHash || !!burn.withdrawal?.id)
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

/** Record the status of the latest Circle withdrawal for this burn. */
export async function pollUsdcxDestination(tx: ITransaction): Promise<void> {
  const extra = tx.extraInputs;
  const burn = extra?.usdcxBurn;
  const amount = tx.amount;
  if (
    tx.restoredFromBackup ||
    tx.type !== 'bridged-send' ||
    tx.status !== ITransactionStatus.Completed ||
    extra?.provider !== 'usdcx' ||
    !burn ||
    !needsUsdcxDestinationCheck(burn) ||
    !amount ||
    amount <= 0n
  ) {
    return;
  }

  const chainId = extra.destinationNetwork;
  const destinationChain = EVM_CHAIN_DEFINITIONS.find(chain => chain.id === chainId);
  if (!destinationChain) return;
  const legacyNetwork = destinationChain.testnet ? 'testnet' : 'mainnet';
  const currentNetwork = getEffectiveNetworkName();
  const network = burn.sourceNetwork ?? extra.bridgeOperation?.walletScope?.network ?? tx.badgeNetwork ?? legacyNetwork;
  if (network !== currentNetwork || (network !== 'mainnet' && network !== 'testnet')) return;

  const lookup =
    burn.payout?.transactionHash && burn.withdrawal?.id
      ? burn.withdrawal
      : await readUsdcxWithdrawal(network, burn.noteId);
  if (!lookup) return;

  const rows = Repo.transactions.where({ id: tx.id });
  const updateBurn = (row: ITransaction, change: (previous: IUsdcxBurn) => IUsdcxBurn | undefined) => {
    const current = row.extraInputs;
    const previous = current?.usdcxBurn;
    if (
      getEffectiveNetworkName() !== network ||
      row.restoredFromBackup ||
      row.type !== 'bridged-send' ||
      row.status !== ITransactionStatus.Completed ||
      current?.provider !== 'usdcx' ||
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
  let payoutChanged = false;
  await rows.modify(row =>
    updateBurn(row, previous => {
      const saved = previous.withdrawal;
      if (saved && saved.revision > lookup.revision) return;
      if (saved?.revision === lookup.revision && saved.id !== lookup.id) return;
      if (saved?.status === 'expired' && (!lookup.id || lookup.id === saved.id)) {
        return lookup.revision > saved.revision
          ? { ...previous, withdrawal: { ...saved, revision: lookup.revision } }
          : undefined;
      }
      currentLookup = true;
      if (saved?.revision === lookup.revision) return;
      const payout = saved?.id === lookup.id ? previous.payout : undefined;
      payoutChanged = previous.payout !== payout;
      return { ...previous, withdrawal: lookup, payout };
    })
  );
  if (payoutChanged) signalTransactionCompleted();
  if (!currentLookup || !lookup.id) return;

  const result = await readCircleWithdrawalStatus(network, burn.noteId, lookup.id);
  if (!result) return;

  payoutChanged = false;
  await rows.modify(row =>
    updateBurn(row, previous => {
      const saved = previous.withdrawal;
      if (saved?.revision !== lookup.revision || saved.id !== lookup.id || saved.status === 'expired') return;
      const { status, transactionHash } = result;
      if (status === 'failed' || status === 'expired') {
        payoutChanged = !!previous.payout;
        return { ...previous, withdrawal: { ...saved, status }, payout: undefined };
      }
      const payout =
        transactionHash && transactionHash !== previous.payout?.transactionHash
          ? { transactionHash }
          : (previous.payout ?? {});
      payoutChanged = previous.payout !== payout;
      if (!payoutChanged && status === 'confirmed') return;
      return { ...previous, withdrawal: status === 'finalized' ? { ...saved, status } : saved, payout };
    })
  );
  if (payoutChanged) signalTransactionCompleted();
}
