import { isAddress } from 'viem';

import { RelayApiError } from 'lib/evm-relay/errors';
import type { PendingRelayDeposit } from 'lib/evm-relay/pending-deposit';
import type { RelaySource } from 'lib/evm-relay/source';
import { walletRaised } from 'lib/telemetry/bridge-receive-failure';
import { readEvmErc20Allowance } from 'lib/walletconnect/receipt';
import type { DepositAmountValue, DepositFee } from 'screens/deposit-flow/types';

import { readErc20Balance, readEthBalance } from './deposit-rpc';
import { NATIVE_TOKEN_ADDRESS, toBaseUnits } from './deposit-screen-helpers';
import type { RelayArrivalEffects } from './relay-arrival-fee';
import { reviewedReceiveUnits, scaledReviewedReceive } from './relay-arrival-terms';
import { recordedFeeReserveOf } from './relay-fee-reserve';

/**
 * The steps of the deposit-address flow of a relay source. `restoring` reads the pending deposit of `?pending=<id>`;
 * `processing` follows the tracked row to its success or failure.
 */
export type RelayStep = 'restoring' | 'amount' | 'review' | 'address' | 'processing';

/**
 * Where the start of the bridge for a pending deposit is. `quoting`: an Epoch deposit asked for a new quote when the
 * funds arrived. `pricing`: a `deduct` deposit gets its exact relay fees (`relay-arrival-fee.ts`). `starting`: the
 * deposit is claimed and the row is being created.
 */
export type RelayStartPhase = 'idle' | 'quoting' | 'pricing' | 'starting';

/** The relay estimate is asked only while the amount step or the review step is on screen. */
export function relayStepAsksEstimate(step: RelayStep): boolean {
  return step === 'amount' || step === 'review';
}

/**
 * True while the start of the pending deposit runs: the deposit starts, or it gets its exact relay fees. The address
 * step then shows "starting" and does not go back.
 */
export function startUnderWay(phase: RelayStartPhase): boolean {
  return phase === 'starting' || phase === 'pricing';
}

/**
 * The reads of the pricing of a pending deposit (`priceRelayArrival`), for the relay address `source` and the source
 * token. The pricing reads and quotes only: it sends nothing.
 */
export function relayArrivalEffects(
  source: RelaySource,
  chainId: number,
  token: string | undefined
): RelayArrivalEffects {
  const sourceToken = (): `0x${string}` => {
    if (token === undefined || !isAddress(token)) throw walletRaised(new Error('The deposit has no source token.'));
    return token;
  };
  return {
    readBalance: () => {
      const address = sourceToken();
      return address.toLowerCase() === NATIVE_TOKEN_ADDRESS
        ? readEthBalance(source.address, chainId)
        : readErc20Balance(source.address, address, chainId);
    },
    readAllowance: spender => readEvmErc20Allowance(sourceToken(), source.address, spender, chainId)
  };
}

/**
 * The reviewed receive amount of an Epoch deposit when its funds arrive (`relay-arrival-terms.ts`). With the exact
 * relay fees the deposit bridges more than the review did, so the reviewed amount grows by the same ratio. Null when
 * the record has no reviewed amount.
 */
export function arrivalReceiveFloor(
  deposit: PendingRelayDeposit,
  receiveDecimals: number,
  reserve: bigint | null
): bigint | null {
  const reviewed = reviewedReceiveUnits(deposit, receiveDecimals);
  if (reviewed === null || reserve === null) return reviewed;
  const typed = BigInt(deposit.amountBaseUnits);
  return scaledReviewedReceive(reviewed, typed - recordedFeeReserveOf(deposit), typed - reserve);
}

/**
 * The pending deposit whose arrival the address step reads, or null: none off the address step, and none on a chain
 * that the relay service does not serve (the step then says so, and reads nothing). `servedChains` undefined: the
 * service answer is not known, so the read goes on and the relay answers for the chain itself.
 */
export function arrivalTargetOf(
  step: RelayStep,
  deposit: PendingRelayDeposit | null,
  servedChains: readonly number[] | undefined
): PendingRelayDeposit | null {
  if (step !== 'address' || deposit === null) return null;
  return servedChains === undefined || servedChains.includes(deposit.chainId) ? deposit : null;
}

/** False when the relay does not serve the chain of the pending deposit: by the service list, or by its answer. */
export function pendingChainServed(
  deposit: PendingRelayDeposit | null,
  servedChains: readonly number[] | undefined,
  arrivalError: unknown
): boolean {
  if (deposit === null) return true;
  if (arrivalError instanceof RelayApiError && arrivalError.code === 'unsupported_chain') return false;
  return servedChains === undefined || servedChains.includes(deposit.chainId);
}

/** The amount a review shows while its quote refreshes. */
export const ZERO_AMOUNT: DepositAmountValue = { amount: '0' };

/** What a pending deposit delivers, as it was reviewed. */
export function pendingDepositReceived(deposit: PendingRelayDeposit): DepositAmountValue {
  return { amount: deposit.outputAmount ?? deposit.amount };
}

/**
 * The bridge fee of a pending deposit. Agglayer takes none. On Epoch and on Circle it is what is sent less what arrives,
 * both in the source token (the Epoch tokens arrive as the same asset, and Circle's USDC arrives 1:1 as USDCx): Circle's
 * executor fee, and none on a direct xReserve deposit. In `deduct` mode the relay fee reserve of the record is part of
 * the fee on every route, Agglayer too.
 */
export function pendingDepositFee(deposit: PendingRelayDeposit): DepositFee {
  if (deposit.route === 'agglayer' && recordedFeeReserveOf(deposit) === 0n) return { kind: 'none' };
  const sent = BigInt(deposit.amountBaseUnits);
  const received =
    deposit.outputAmount === undefined ? null : toBaseUnits(deposit.outputAmount, deposit.token.decimals);
  return received !== null && sent > received
    ? { kind: 'amount', value: { amount: sent - received, decimals: deposit.token.decimals } }
    : { kind: 'none' };
}
