/**
 * The source funds of a failed Fast (Epoch) deposit that are at its deposit address: Epoch sent them back out of its
 * lock, or they never left. This module has the rules only. `returned-deposit-watch.ts` reads and records.
 */
import { type Address, isAddress, parseUnits } from 'viem';

import type { IBridgedReceiveExtraInputs, ITransaction } from 'lib/miden/db/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectEpochDepositTokens } from 'lib/remote-config/values';

/** What the row of a failed Epoch deposit says of its source funds. */
export interface FailedEpochDeposit {
  sourceAddress: string;
  sourceChainId: number;
  /** The amount sent, decimal text. */
  sourceAmount: string;
  sourceSymbol: string;
  /** The token contract, when the row has it (`IEpochLockedDeposit.tokenAddress`). */
  tokenAddress?: string;
}

/** The source token of a failed deposit, as the config names it now. The address is in lower case. */
export interface FailedDepositToken {
  address: Address;
  symbol: string;
  decimals: number;
}

/**
 * The failed Fast deposit of `row`, or null when the row is not one. A row from a backup gives null, since the wallet
 * never acts on its contents. The caller checks the lock: a deposit that is still in it is not at the address.
 */
export function failedEpochDepositOf(
  row: Pick<ITransaction, 'type' | 'extraInputs' | 'restoredFromBackup' | 'recovered'>
): FailedEpochDeposit | null {
  if (row.type !== 'bridged-receive' || row.restoredFromBackup || row.recovered) return null;
  const inputs: IBridgedReceiveExtraInputs | undefined = row.extraInputs;
  if (inputs === undefined || inputs.provider !== 'epoch' || inputs.phase !== 'failed') return null;
  const { sourceAddress, sourceChainId, sourceAmount, sourceSymbol } = inputs;
  if (!sourceAddress || sourceChainId === undefined || !sourceAmount || !sourceSymbol) return null;
  return {
    sourceAddress,
    sourceChainId,
    sourceAmount,
    sourceSymbol,
    tokenAddress: inputs.epochLockedDeposit?.tokenAddress
  };
}

/**
 * The token of `deposit`, by its contract, else by its symbol. Null when Epoch does not take it now, or when its symbol
 * names more than one token: the wallet does not guess.
 */
export function failedDepositTokenOf(
  snapshot: BridgeConfigSnapshot,
  { sourceChainId, sourceSymbol, tokenAddress }: FailedEpochDeposit
): FailedDepositToken | null {
  const contract = tokenAddress?.toLowerCase();
  const matches = selectEpochDepositTokens(snapshot, sourceChainId).filter(token =>
    contract === undefined ? token.symbol === sourceSymbol : token.address.toLowerCase() === contract
  );
  const [match] = matches;
  if (match === undefined || matches.length > 1) return null;
  const address = match.address.toLowerCase();
  return isAddress(address) ? { address, symbol: match.symbol, decimals: match.decimals } : null;
}

/**
 * The part of `balance` that is this deposit, in base units: the amount sent, or the balance when it is less (the relay
 * keeps the fee of the first try). Null when the address holds less than half of the deposit: that balance is the rest
 * of something else.
 */
export function returnedUnitsOf(balance: bigint, deposit: FailedEpochDeposit, decimals: number): bigint | null {
  const sent = baseUnitsOf(deposit.sourceAmount, decimals);
  if (sent === null || sent <= 0n || balance * 2n < sent) return null;
  return balance < sent ? balance : sent;
}

function baseUnitsOf(amount: string, decimals: number): bigint | null {
  try {
    return parseUnits(amount.trim(), decimals);
  } catch {
    return null;
  }
}
