import { isHash } from 'viem';

import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import { ITransactionStatus, type ITransaction, type IUsdcxBurn } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { EVM_CHAIN_DEFINITIONS } from 'lib/walletconnect/config';

import { usdcxDestinations } from './constant';
import { readGatewayPayoutSource, verifyUsdcxPayout } from './payout-proof';
import { readFinalizedCircleWithdrawal, readUsdcxWithdrawal } from './withdrawal-status-api';

export function isUsdcxPayoutConfirmed(burn: IUsdcxBurn | undefined): boolean {
  return burn?.phase === 'confirmed' && (!!burn.payout || !!burn.destinationBalanceConfirmed);
}

export function isUsdcxDestinationPending(burn: IUsdcxBurn): boolean {
  return burn.phase === 'confirmed' && isHash(burn.noteId) && !isUsdcxPayoutConfirmed(burn);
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

/** Verify the payout for the latest Circle attempt that Miden names for this burn. */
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
    !isUsdcxDestinationPending(burn) ||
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

  const lookup = await readUsdcxWithdrawal(network, burn.noteId);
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
      previous.destinationUsdc !== burn.destinationUsdc ||
      !isUsdcxDestinationPending(previous)
    ) {
      return;
    }
    const next = change(previous);
    if (next) row.extraInputs = { ...current, usdcxBurn: next };
  };

  let currentLookup = false;
  await rows.modify(row =>
    updateBurn(row, previous => {
      const saved = previous.withdrawal;
      if (saved && saved.revision > lookup.revision) return;
      if (saved?.revision === lookup.revision && saved.id !== lookup.id) return;
      currentLookup = true;
      if (saved?.revision === lookup.revision) return;
      return { ...previous, withdrawal: lookup };
    })
  );
  if (!currentLookup || !lookup.id) return;

  const finalized = await readFinalizedCircleWithdrawal(network, burn.noteId, lookup.id);
  if (!finalized || getEffectiveNetworkName() !== network) return;
  const usdc = burn.destinationUsdc ?? usdcxDestinations().get(chainId)?.usdc;
  if (!usdc) return;
  const before = burn.destinationBalanceBefore;

  const payout = await verifyUsdcxPayout({
    ...finalized,
    chainId,
    recipient: extra.destinationAddress,
    usdc,
    burnNoteId: burn.noteId,
    amount,
    afterBlock: before && BigInt(before.blockNumber),
    source: await readGatewayPayoutSource()
  });
  if (!payout) return;

  let recorded = false;
  await rows.modify(row =>
    updateBurn(row, previous => {
      if (previous.withdrawal?.revision !== lookup.revision || previous.withdrawal.id !== lookup.id) return;
      recorded = true;
      return { ...previous, payout };
    })
  );
  if (recorded) signalTransactionCompleted();
}
