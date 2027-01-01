/** The wallet rows of the trips of a loan: `bridged-send` out of Miden, and `bridged-receive` back. */
import { formatUnits, type Hash } from 'viem';

import { registerPendingBridgeIn } from 'lib/miden/activity/bridge-in';
import type { ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { updateBridgedReceivePhase } from 'lib/miden/transaction/complete';
import { initiateBridgedReceiveTransaction } from 'lib/miden/transaction/initiate';
import { getNativeAssetId } from 'lib/miden-chain/native-asset';

import { borrowLinkOf } from './link';
import type { BorrowBurnRecord, BorrowLoanRecord, BorrowOperationRecord } from './record';
import { BORROW_ETH_DECIMALS, BORROW_USDC_DECIMALS, type BorrowDepositRecord, type IBorrowLink } from './types';

export const borrowLink = (loanId: string, { id, kind }: BorrowOperationRecord): IBorrowLink => ({
  loanId,
  operationId: id,
  kind
});

export const rowOf = (rowId: string): Promise<ITransaction | undefined> => Repo.transactions.get(rowId);

/** The row that sent the money of `operation` out of Miden. The record can miss its id after a crash. */
export async function sendRowOf(operation: BorrowOperationRecord): Promise<ITransaction | undefined> {
  const known = operation.sendTxId === undefined ? undefined : await rowOf(operation.sendTxId);
  if (known !== undefined) return known;
  const rows = await Repo.transactions.where('type').equals('bridged-send').toArray();
  return rows.find(row => borrowLinkOf(row)?.operationId === operation.id);
}

interface ReceiveRow {
  id: string;
  args: Omit<Parameters<typeof initiateBridgedReceiveTransaction>[0], 'pendingRelayDepositId'>;
  facts: NonNullable<Parameters<typeof updateBridgedReceivePhase>[2]>;
}

/** Writes a row with a fixed id, with its first facts, in one transaction. A second call changes nothing. */
async function addReceiveRow({ id, args, facts }: ReceiveRow): Promise<void> {
  await Repo.db.transaction('rw', Repo.transactions, async () => {
    if (await Repo.transactions.get(id)) return;
    await initiateBridgedReceiveTransaction({ ...args, pendingRelayDepositId: id });
    await updateBridgedReceivePhase(id, 'delivering', facts);
  });
}

/** The row of a mined Circle burn. The claim pairing of the wallet finishes it. Gives its id. */
export async function addUsdcRow(
  loan: BorrowLoanRecord,
  operation: BorrowOperationRecord,
  burn: BorrowBurnRecord,
  hash: Hash
): Promise<string> {
  const id = `${operation.id}-usdc`;
  const units = BigInt(burn.units);
  const amount = formatUnits(units, BORROW_USDC_DECIMALS);
  await addReceiveRow({
    id,
    args: {
      accountId: loan.accountId,
      amount: units,
      // USDCx is the native asset of Miden.
      faucetId: await getNativeAssetId(),
      provider: 'usdcx',
      sourceAddress: loan.address,
      sourceChainId: loan.chainId,
      sourceAmount: amount,
      sourceSymbol: 'USDC',
      outputAmount: amount,
      outputSymbol: 'USDCx',
      borrow: borrowLink(loan.id, operation)
    },
    facts: {
      evmTxHash: hash,
      usdcxRemoteRecipient: burn.remoteRecipient,
      cctp: { sourceDomain: burn.sourceDomain, forwarded: true, forwardFee: burn.forwardFee }
    }
  });
  return id;
}

/** The row of an ETH trip that Epoch accepted. An operation can have several trips, and the nonce tells them apart. */
export async function addEthRow(
  loan: BorrowLoanRecord,
  operation: BorrowOperationRecord,
  deposit: BorrowDepositRecord
): Promise<string> {
  const id = `${operation.id}-eth-${deposit.nonce}`;
  const units = BigInt(deposit.minimumUnits);
  const sourceAmount = formatUnits(BigInt(deposit.wei), BORROW_ETH_DECIMALS);
  const { hash: evmTxHash, nonce: intentNonce, allocatorUrl: epochAllocatorUrl } = deposit;
  await addReceiveRow({
    id,
    args: {
      accountId: loan.accountId,
      amount: units,
      faucetId: deposit.faucetId,
      provider: 'epoch',
      sourceAddress: loan.address,
      sourceChainId: loan.chainId,
      epochAllocatorUrl,
      sourceAmount,
      sourceSymbol: 'ETH',
      outputAmount: formatUnits(units, deposit.midenDecimals),
      outputSymbol: 'ETH',
      borrow: borrowLink(loan.id, operation)
    },
    facts: { evmTxHash, intentNonce, epochAllocatorUrl }
  });
  await registerPendingBridgeIn(loan.address, intentNonce, {
    provider: 'epoch',
    sourceAmount,
    sourceSymbol: 'ETH',
    intentNonce,
    evmTxHash,
    bridgeReceiveTxId: id,
    epochAllocatorUrl
  });
  return id;
}
