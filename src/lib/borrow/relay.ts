/**
 * The relay for a loan address: the check before money moves, one batch, and the state of a stored batch. The loan key
 * signs through the vault (`signBorrowLoan`).
 */
import { COMPACT_ADDRESS } from '@epoch-protocol/epoch-intents-sdk/dist/constants.js';
import type { Address } from 'viem';

import { getBorrowRelayBaseUrl } from 'lib/evm-relay/base-url';
import type { BatchCall } from 'lib/evm-relay/batch';
import { fetchRelayAccount } from 'lib/evm-relay/client';
import { RelayUnavailableError } from 'lib/evm-relay/errors';
import type { RelayReviewedFee } from 'lib/evm-relay/guards';
import { estimateRelayFee } from 'lib/evm-relay/quote';
import { createRelaySubmitter, type RelayJobCheck, type RelaySubmitter } from 'lib/evm-relay/submit';
import type { RelayJobRef } from 'lib/evm-relay/types';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import { getBorrowRelayChain } from 'lib/remote-config/values';
import type { BorrowEpochClaim } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { getUsdcxExecutorSource } from 'lib/usdcx/constant';

import { buildAddCalls } from './batches';
import type { BorrowLoan } from './types';

/** The relay does not take the calls of a loan now. It is thrown before any money moves. */
export class BorrowUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'BorrowUnavailableError';
  }
}

type LoanKey = Pick<BorrowLoan, 'accountId' | 'loanIndex' | 'address' | 'chainId'>;

interface SignOptions {
  /** The highest fee of the batch that the submitter accepts. */
  maxFeeMicroUsd?: bigint;
  /** Required for a batch with an Epoch deposit: the vault builds the intent again from it. */
  epochClaim?: BorrowEpochClaim;
}

function submitterOf(loan: LoanKey, { maxFeeMicroUsd, epochClaim }: SignOptions = {}): RelaySubmitter {
  // The loans have a relay section of their own, so a user can close a loan while `features.relayDeposit` is off.
  const chain = getBorrowRelayChain(loan.chainId);
  if (chain === null) {
    throw new RelayUnavailableError('not_configured', `borrow: the relay does not serve chain ${loan.chainId}`);
  }
  const { accountId, loanIndex, address } = loan;
  return createRelaySubmitter({
    chain,
    address,
    baseUrl: getBorrowRelayBaseUrl() ?? undefined,
    maxFeeMicroUsd,
    sign: request => useWalletStore.getState().signBorrowLoan(accountId, loanIndex, request, epochClaim)
  });
}

const SAMPLE_WEI = 10n ** 14n;
/** The check asks only if the relay answers. The fee itself has its own limit in the review. */
const ANY_FEE_MICRO_USD = 10_000_000_000n;

/** The contracts that the batches of a loan call. */
function loanTargets(market: BorrowMarketConfig): string[] {
  const compact = COMPACT_ADDRESS[market.chainId];
  if (compact === undefined) throw new BorrowUnavailableError('borrow: Epoch has no lock contract on this chain');
  return [
    market.pool,
    market.collateral.contractAddress,
    market.loan.contractAddress,
    market.swapRouter,
    getUsdcxExecutorSource(market.chainId).tokenMessengerWithFees,
    compact
  ];
}

async function relayTakesTargets(market: BorrowMarketConfig, address: Address): Promise<boolean> {
  const targets = loanTargets(market);
  const { mode, allowedTargets, sponsorsRecovery } = await fetchRelayAccount(
    { chainId: market.chainId, address },
    { baseUrl: getBorrowRelayBaseUrl() ?? undefined }
  );
  const allowed = allowedTargets?.map(target => target.toLowerCase());
  const takesAll = allowed === undefined || targets.every(target => allowed.includes(target.toLowerCase()));
  return mode === 'deduct' && sponsorsRecovery === true && takesAll;
}

/**
 * Checks that the relay takes each contract that a loan calls, also those that bring the ETH back. ETH must never leave
 * Miden for a loan that the relay cannot open or close.
 */
export async function assertRelayTakesBorrow(market: BorrowMarketConfig, address: Address): Promise<void> {
  const check = Promise.all([relayTakesTargets(market, address), assertRelayFunded(market, address)]);
  const [takes] = await check.catch((error: unknown) => {
    throw new BorrowUnavailableError('borrow: the relay cannot run a loan now', error);
  });
  if (!takes) throw new BorrowUnavailableError('borrow: the relay does not take the calls of a loan');
}

/** In `deduct` mode only an estimate tells that the relayer has no money for gas (`relayer_unfunded`). */
async function assertRelayFunded(market: BorrowMarketConfig, address: Address): Promise<void> {
  const chain = getBorrowRelayChain(market.chainId);
  if (chain === null) {
    throw new RelayUnavailableError('not_configured', `borrow: the relay does not serve chain ${market.chainId}`);
  }
  // The relay runs an estimate as its own account, so the sample locks a tiny amount of its own ETH.
  const sample = buildAddCalls({ market, address: chain.executor, feeUnits: 0n, availableWei: SAMPLE_WEI });
  await estimateRelayFee(address, market.chainId, sample.calls, sample.fee, {
    chain,
    baseUrl: getBorrowRelayBaseUrl() ?? undefined,
    maxFeeMicroUsd: ANY_FEE_MICRO_USD
  });
}

export interface LoanBatch extends SignOptions {
  calls: BatchCall[];
  /** The fee that the relay signed for these calls. Absent for a recovery call, which the relay pays for. */
  fee?: RelayReviewedFee;
  /** The Compact lock that the one call frees. */
  lockId?: bigint;
  /** Unix seconds. The batch must not execute after this time, because the Circle quote in it ends then. */
  deadline?: number;
  /** Stores the job. It runs after the signature and before the POST, and a throw posts nothing. */
  onJob(job: RelayJobRef): Promise<void>;
}

/** Signs and relays one batch of a loan, and waits until it is mined. */
export async function sendLoanBatch(loan: LoanKey, batch: LoanBatch): Promise<void> {
  const { calls, fee, lockId, deadline, onJob, maxFeeMicroUsd, epochClaim } = batch;
  const recovery = lockId === undefined ? undefined : { lockId };
  await submitterOf(loan, { maxFeeMicroUsd, epochClaim }).submit(calls, { fee, recovery, deadline, onJob });
}

/** One read of a stored job. It signs nothing. */
export const checkLoanJob = (loan: LoanKey, job: RelayJobRef): Promise<RelayJobCheck> => submitterOf(loan).check(job);
