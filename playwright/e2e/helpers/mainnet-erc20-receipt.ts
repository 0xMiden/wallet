import { erc20Abi, parseEventLogs, type Address } from 'viem';

/** Extract the single non-self ERC-20 `Transfer` amount received by `recipient` for `token`. */
export function extractErc20Received(
  logs: Parameters<typeof parseEventLogs>[0]['logs'],
  token: Address,
  recipient: Address
): bigint {
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs, strict: true }).filter(
    log =>
      log.address.toLowerCase() === token.toLowerCase() &&
      log.args.to.toLowerCase() === recipient.toLowerCase() &&
      log.args.from.toLowerCase() !== recipient.toLowerCase()
  );
  const transfer = transfers[0];
  if (!transfer || transfers.length !== 1) {
    throw new Error(`Expected exactly one ERC-20 Transfer to ${recipient}, found ${transfers.length}`);
  }
  return transfer.args.value;
}
