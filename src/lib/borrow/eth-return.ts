/**
 * The way of ETH from a loan address back to Miden: a deposit in The Compact that holds an Epoch intent, and the calls
 * that take the ETH out of The Compact when Epoch refuses it. This module moves nothing: it gives calls and records.
 */
import { APIError, COMPACT_ABI, EpochIntentSDK, type EpochIntentSDKConfig } from '@epoch-protocol/epoch-intents-sdk';
import { buildCreateAllocationRequest } from '@epoch-protocol/epoch-intents-sdk/dist/sdk/quote.js';
import { getCompactData } from '@epoch-protocol/epoch-intents-sdk/dist/services/compact-data.js';
import { type Address, encodeFunctionData, zeroAddress } from 'viem';

import {
  COMPACT_DEPOSIT_ABI,
  compactDepositCalls,
  compactLockTagOf
} from 'app/templates/EvmConnectModal/relay-fee-estimate';
import { getEVMToMidenSendQuote } from 'lib/epoch/bridge';
import {
  type CompactLockConfig,
  compactLockId,
  type CompactLockState,
  readCompactLockConfig,
  readCompactLockState
} from 'lib/epoch/bridge-in-lock-scan';
import { readCompactData, REGISTRATION_LAG, submitWhenRegistered } from 'lib/epoch/bridge-in-recovery';
import { buildEpochReadOnlyWalletClient } from 'lib/epoch/client';
import { MIDEN_DESTINATION_CHAIN_ID } from 'lib/epoch/config';
import { readEpochIntentStatus } from 'lib/epoch/intent-status';
import { convertUnits } from 'lib/epoch/send-amount-search';
import type { BatchCall } from 'lib/evm-relay/batch';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { BridgeConfigUnavailableError, getEpochAllocatorUrl, selectEpochToken } from 'lib/remote-config/values';

import { BorrowReadError, BorrowWaitError } from './failures';
import type { BorrowDepositRecord } from './record';
import { BORROW_ETH_DECIMALS, type BorrowLoan } from './types';

type ReturnLoan = Pick<BorrowLoan, 'accountId' | 'address' | 'chainId'>;

/** The one lock of native ETH that a loan address has, from the chain. */
export interface EthLock {
  config: CompactLockConfig;
  id: bigint;
  balance: bigint;
  withdrawal: NonNullable<CompactLockState['withdrawal']>;
}

/** Reads the ETH locks of `addresses`, in their order. A part that cannot be read is an error and never zero. */
export async function readEthLocks(chainId: number, addresses: readonly Address[]): Promise<EthLock[]> {
  const config = await readCompactLockConfig(getEpochAllocatorUrl(), chainId);
  const id = compactLockId(config.allocator, config.resetPeriod, config.scope, zeroAddress);
  return Promise.all(
    addresses.map(async address => {
      const { balance, withdrawal } = await readCompactLockState(chainId, address, id, config.compact);
      if (balance === undefined || withdrawal === undefined) throw new BorrowReadError('the lock');
      return { config, id, balance, withdrawal };
    })
  );
}

export async function readEthLock(chainId: number, address: Address): Promise<EthLock> {
  const [lock] = await readEthLocks(chainId, [address]);
  if (lock === undefined) throw new BorrowReadError('the lock');
  return lock;
}

function sdkOf({ address, chainId }: ReturnLoan, allocatorUrl: string) {
  // The loan key signs through the vault, so the SDK gets a client that only reads.
  const config: EpochIntentSDKConfig = {
    apiBaseUrl: allocatorUrl,
    walletClient: buildEpochReadOnlyWalletClient(address, { chainOverride: chainId })
  };
  return { config, sdk: new EpochIntentSDK(config) };
}

/** A call with the size and the cost of a deposit of `wei`, for the first price of a batch. It is never signed. */
export const sampleDepositCalls = (lock: EthLock, wei: bigint): BatchCall[] =>
  compactDepositCalls(lock.config, zeroAddress, wei);

/** The request without `bigint` values, so that a record can hold it. */
const plainRequest = (request: BorrowDepositRecord['request']): BorrowDepositRecord['request'] =>
  JSON.parse(JSON.stringify(request, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value)));

export interface EthDeposit {
  calls: BatchCall[];
  record: BorrowDepositRecord;
}

/** Asks Epoch for the price of `wei`, and builds the deposit that holds exactly this intent. */
export async function buildEthDeposit(loan: ReturnLoan, lock: EthLock, wei: bigint): Promise<EthDeposit> {
  const { accountId, address, chainId } = loan;
  const allocatorUrl = getEpochAllocatorUrl();
  const route = selectEpochToken(getBridgeConfigSnapshot(), chainId, 'ETH');
  const { midenFaucetId, midenDecimals } = route ?? {};
  if (midenFaucetId === undefined || midenDecimals === undefined) {
    throw new BridgeConfigUnavailableError('epoch.midenFaucetId');
  }
  const { config, sdk } = sdkOf(loan, allocatorUrl);
  const { taskTypeString, intentData, params } = await getEVMToMidenSendQuote(
    sdk,
    {
      sourceChainId: chainId,
      destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
      evmSourceAddress: address,
      evmTokenAddress: zeroAddress,
      isNative: true,
      midenRecipientId: accountId,
      midenFaucetId,
      tokenInAmount: wei.toString()
    },
    address
  );
  const data = { isNative: true, sponsorAddress: address, taskTypeString, intentData };
  const compact = readCompactData(await getCompactData(config, data));
  if (compact === undefined || compact.lockId !== lock.id.toString()) {
    throw new Error('borrow: Epoch gave an intent for another lock');
  }
  const { compactData, claimHash, typehash, witnessTypeString } = compact;
  const request = plainRequest(buildCreateAllocationRequest(config, compactData, witnessTypeString, wei.toString()));
  const { nonce, expires } = request.compact;
  const args: readonly [`0x${string}`, `0x${string}`, `0x${string}`] = [
    compactLockTagOf(lock.config),
    claimHash,
    typehash
  ];
  const call: BatchCall = {
    to: lock.config.compact,
    value: wei,
    data: encodeFunctionData({ abi: COMPACT_DEPOSIT_ABI, functionName: 'depositNativeAndRegister', args })
  };
  return {
    calls: [call],
    record: {
      wei: wei.toString(),
      nonce: BigInt(nonce).toString(),
      expires: BigInt(expires).toString(),
      minimumUnits: params.minTokenOut,
      faucetId: midenFaucetId,
      midenDecimals,
      allocatorUrl,
      request
    }
  };
}

/** What a deposit gives on Miden, in wei. */
export const depositOutputWei = ({ minimumUnits, midenDecimals }: BorrowDepositRecord): bigint =>
  convertUnits(BigInt(minimumUnits), midenDecimals, BORROW_ETH_DECIMALS, 'down');

/** True when Epoch knows the intent of this deposit, so it took the ETH. */
export async function epochHasDeposit(loan: ReturnLoan, deposit: BorrowDepositRecord): Promise<boolean> {
  const { sdk } = sdkOf(loan, deposit.allocatorUrl);
  try {
    return (await readEpochIntentStatus(sdk, loan.address, deposit.nonce)).length > 0;
  } catch (error) {
    if (error instanceof APIError && error.status === 404) return false;
    throw error;
  }
}

/** Epoch reads the chain a little later than the wallet, so it can miss a new deposit for some minutes. */
const LAG_MS = 10 * 60_000;

/**
 * Asks Epoch to start the trip of a deposit that was mined at `minedAt`. It throws when Epoch refuses or does not
 * answer.
 */
export async function startEpochTrip(loan: ReturnLoan, deposit: BorrowDepositRecord, minedAt: number): Promise<void> {
  try {
    await submitWhenRegistered(sdkOf(loan, deposit.allocatorUrl).sdk, deposit.request);
  } catch (error) {
    const lags = error instanceof Error && REGISTRATION_LAG.test(error.message) && Date.now() - minedAt < LAG_MS;
    throw lags ? new BorrowWaitError('Epoch does not see the deposit yet') : error;
  }
}

export type LockCall = 'enable' | 'disable' | 'withdraw';

/** The one call that frees the lock. A withdrawal takes the whole balance, to the loan address only. */
export function lockCallOf(kind: LockCall, { config, id, balance }: EthLock, address: Address): BatchCall {
  const data = (): `0x${string}` => {
    switch (kind) {
      case 'enable':
        return encodeFunctionData({ abi: COMPACT_ABI, functionName: 'enableForcedWithdrawal', args: [id] });
      case 'disable':
        return encodeFunctionData({ abi: COMPACT_ABI, functionName: 'disableForcedWithdrawal', args: [id] });
      case 'withdraw':
        return encodeFunctionData({ abi: COMPACT_ABI, functionName: 'forcedWithdrawal', args: [id, address, balance] });
    }
  };
  return { to: config.compact, value: 0n, data: data() };
}
