import {
  RelayApiError,
  RelayExpiredError,
  RelayMismatchError,
  RelayNotSubmittedError,
  RelayProviderRpcError,
  RelayRefusedError,
  RelayRevertedError,
  RelayStillPendingError,
  RelayUnavailableError,
  RelayUnknownOutcomeError
} from 'lib/evm-relay/errors';
import type {
  BridgeBalanceCheck,
  BridgeReceiveFailureSource,
  BridgeReceiveFailureStep,
  BridgeReceiveRequestClient
} from 'lib/telemetry/bridge-receive-failure';
import { isUsdcxDomainNotRegisteredError } from 'lib/usdcx/deposit';
import { isUsdcxExecutorBalanceTooLowError, isUsdcxForwardQuoteUnavailableError } from 'lib/usdcx/executor';

import { RelayFeeRefusedError } from './relay-fee-reserve';

export class DepositBalanceError extends Error {
  constructor(
    readonly id: 'bridgeDepositBalanceReadFailed' | 'bridgeDepositBalanceTooLow',
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
  }
}

/**
 * What a relay error means for the deposit row. `open`: the job can still execute, so the row stays open and nothing
 * signs again. `reverted`, `expired`: the job is final and did not execute. `refused`: the relay stored no job.
 */
type RelayDepositOutcome = 'open' | 'reverted' | 'expired' | 'refused';

// Errors that end a relay attempt before a job is stored: the relay or the wallet refused it.
const RELAY_REFUSALS = [
  RelayApiError,
  RelayUnavailableError,
  RelayRefusedError,
  RelayMismatchError,
  RelayProviderRpcError,
  // The wallet refused the quoted fee before it signed anything (`relay-fee-reserve.ts`).
  RelayFeeRefusedError
];

export function relayDepositOutcome(err: unknown): RelayDepositOutcome | undefined {
  if (err instanceof RelayUnknownOutcomeError || err instanceof RelayStillPendingError) return 'open';
  if (err instanceof RelayRevertedError) return 'reverted';
  if (err instanceof RelayExpiredError || err instanceof RelayNotSubmittedError) return 'expired';
  return RELAY_REFUSALS.some(type => err instanceof type) ? 'refused' : undefined;
}

function balanceCheckOf(err: unknown): BridgeBalanceCheck | undefined {
  if (err instanceof DepositBalanceError) return err.id === 'bridgeDepositBalanceTooLow' ? 'too_low' : 'read_failed';
  return isUsdcxExecutorBalanceTooLowError(err) ? 'too_low' : undefined;
}

export function failureSource(
  step: BridgeReceiveFailureStep,
  err: unknown,
  requestClient?: BridgeReceiveRequestClient
): BridgeReceiveFailureSource {
  const balanceCheck = balanceCheckOf(err);
  return {
    step,
    cause: err,
    origin: 'deposit_screen',
    ...(balanceCheck === undefined ? {} : { balanceCheck }),
    ...(requestClient === undefined ? {} : { requestClient })
  };
}

// A USDCx refusal is thrown where the deposit decided it, so it names its own step.
export function usdcxFailureStep(err: unknown, step: BridgeReceiveFailureStep): BridgeReceiveFailureStep {
  if (isUsdcxDomainNotRegisteredError(err)) return 'precheck_domain';
  if (isUsdcxForwardQuoteUnavailableError(err)) return 'precheck_quote';
  if (isUsdcxExecutorBalanceTooLowError(err)) return 'precheck_balance';
  return step;
}

export function errorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const walk = Reflect.get(err, 'walk');
    if (typeof walk === 'function') {
      const root = Reflect.apply(walk, err, []);
      const rootMessage = firstString(root, ['details', 'shortMessage', 'message']);
      if (rootMessage) return rootMessage;
    }

    const message = firstString(err, ['details', 'shortMessage', 'message']);
    if (message) return message;
  }

  return err instanceof Error ? err.message : 'Unknown error';
}

function firstString(source: unknown, keys: string[]): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    const value = Reflect.get(source, key);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}
