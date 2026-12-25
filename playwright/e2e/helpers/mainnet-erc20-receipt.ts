import { erc20Abi, parseEventLogs, type Address, type Hash, type TransactionReceipt } from 'viem';

/** Extract the single non-self ERC-20 `Transfer` amount received by `recipient` for `token`. */
export function extractErc20Received(
  logs: Parameters<typeof parseEventLogs>[0]['logs'],
  token: Address,
  recipient: Address
): bigint {
  const tokenLogs = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs, strict: true }).filter(
    log => log.address.toLowerCase() === token.toLowerCase()
  );
  if (tokenLogs.some(log => log.args.from.toLowerCase() === recipient.toLowerCase())) {
    throw new Error(`ERC-20 Transfer from ${recipient} cannot be self-filled or debited in the same tx`);
  }
  const transfers = tokenLogs.filter(log => log.args.to.toLowerCase() === recipient.toLowerCase());
  const transfer = transfers[0];
  if (!transfer || transfers.length !== 1) {
    throw new Error(`Expected exactly one ERC-20 Transfer to ${recipient}, found ${transfers.length}`);
  }
  return transfer.args.value;
}

/** Verify forward-fill receipt provenance before extracting the single non-self ERC-20 `Transfer` payout. */
export function extractForwardErc20Received(
  receipt: Pick<TransactionReceipt, 'transactionHash' | 'status' | 'from' | 'logs'>,
  expectedHash: Hash,
  token: Address,
  recipient: Address
): bigint {
  if (
    receipt.transactionHash.toLowerCase() !== expectedHash.toLowerCase() ||
    receipt.status !== 'success' ||
    receipt.from.toLowerCase() === recipient.toLowerCase()
  ) {
    throw new Error(`Forward fill receipt ${expectedHash} is uncorrelated, reverted, or self-submitted`);
  }
  return extractErc20Received(receipt.logs, token, recipient);
}
