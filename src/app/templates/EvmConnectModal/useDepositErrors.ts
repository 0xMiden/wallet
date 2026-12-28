import { type Dispatch, type SetStateAction, useCallback } from 'react';

import type { TFunction } from 'i18next';

import { updateBridgedReceivePhase } from 'lib/miden/activity';
import { type BridgeReceiveFailureStep, walletRaised } from 'lib/telemetry/bridge-receive-failure';
import { getChain } from 'lib/walletconnect/config';
import { nativeSigningErrorId, nativeSigningErrorMessage } from 'lib/walletconnect/signing-error';

import { formatBalance } from './deposit-balance-stamps';
import { DepositBalanceError, errorMessage, failureSource, relayDepositOutcome } from './deposit-errors';
import type { DepositError, DepositSource, SlowBridgeStatus } from './deposit-screen-types';
import { relayFeeRefusalOf, type RelayFeeTexts } from './relay-fee-reserve';

interface DepositErrorsInput {
  t: TFunction;
  tokenLabel: string;
  relayFeeTexts: RelayFeeTexts;
  depositSource: DepositSource;
  setSlowStatus: Dispatch<SetStateAction<SlowBridgeStatus>>;
  setSlowError: Dispatch<SetStateAction<DepositError | null>>;
}

/**
 * The balance checks before a wallet prompt and the words of a failed deposit, which the three route handlers share.
 */
export function useDepositErrors({
  t,
  tokenLabel,
  relayFeeTexts,
  depositSource,
  setSlowStatus,
  setSlowError
}: DepositErrorsInput) {
  const readBalanceOrFail = useCallback(
    (chainId: number, readBalance: () => Promise<bigint>): Promise<bigint> =>
      readBalance().catch((cause: unknown) => {
        const network = getChain(chainId)?.name ?? '';
        throw walletRaised(
          new DepositBalanceError(
            'bridgeDepositBalanceReadFailed',
            t('bridgeDepositBalanceReadFailed', { token: tokenLabel, network }),
            { cause }
          )
        );
      }),
    [t, tokenLabel]
  );
  // Read again right before the first wallet prompt: the balance can move after the amount step read it, and a wallet
  // asked for more than it holds refuses only at its own simulation, after an approval has already cost gas (#1431).
  const ensureBalanceCovers = useCallback(
    async (spend: bigint, decimals: number, chainId: number, readBalance: () => Promise<bigint>) => {
      const balance = await readBalanceOrFail(chainId, readBalance);
      if (balance < spend) {
        const network = getChain(chainId)?.name ?? '';
        throw walletRaised(
          new DepositBalanceError(
            'bridgeDepositBalanceTooLow',
            t('bridgeDepositBalanceTooLow', { balance: formatBalance(balance, decimals), token: tokenLabel, network })
          )
        );
      }
    },
    [readBalanceOrFail, t, tokenLabel]
  );

  // Every other failure keeps the screen's own wording.
  const depositError = useCallback(
    (err: unknown): DepositError => ({
      text: nativeSigningErrorMessage(err, t, errorMessage),
      id: nativeSigningErrorId(err) ?? (err instanceof DepositBalanceError ? err.id : 'raw_bridge_deposit_failed')
    }),
    [t]
  );
  // A relay attempt that ended with no executed batch says so; the funds stay at the relay address.
  const relayDepositError = useCallback(
    (err: unknown): DepositError => {
      switch (relayDepositOutcome(err)) {
        case 'reverted':
          return { id: 'raw_bridge_deposit_failed', text: t('depositFlowRelayReverted') };
        case 'expired':
          return { id: 'raw_bridge_deposit_failed', text: t('depositFlowRelayExpired') };
        case 'refused': {
          // A refused relay fee (`deduct` mode) says why: the relay text alone does not.
          const refusal = relayFeeRefusalOf(err);
          return {
            id: 'raw_bridge_deposit_failed',
            text: refusal === undefined ? t('depositFlowRelayRefused') : relayFeeTexts[refusal]
          };
        }
        case 'open':
        case undefined:
        default:
          return depositError(err);
      }
    },
    [depositError, relayFeeTexts, t]
  );
  /**
   * The end of a deposit send that threw, for the Agglayer and the Circle handlers. A relay job whose outcome is not
   * known yet can still execute: the row keeps its job and stays open, and nothing signs again for this deposit. Else
   * the row fails at `step`: a relay error in the words of the relay, every other error in the handler's `ownWords`.
   */
  const settleFailedSend = useCallback(
    async (
      trackingTxId: string,
      err: unknown,
      step: BridgeReceiveFailureStep,
      ownWords: (err: unknown) => DepositError,
      bridgeName: string
    ): Promise<void> => {
      const outcome = relayDepositOutcome(err);
      if (outcome === 'open') {
        console.warn(`[EvmBridgeDepositScreen] ${bridgeName} relay outcome not known yet`, err);
        setSlowStatus('submitted');
        return;
      }
      console.error(`[EvmBridgeDepositScreen] ${bridgeName} bridge failed`, err);
      const failure =
        depositSource.client === 'relay' && outcome !== undefined ? relayDepositError(err) : ownWords(err);
      setSlowError(failure);
      setSlowStatus('failed');
      await updateBridgedReceivePhase(trackingTxId, 'failed', {
        error: failure.text,
        errorId: failure.id,
        failure: {
          ...failureSource(
            step,
            err,
            step === 'wallet_approve' || step === 'wallet_deposit' ? depositSource.client : undefined
          ),
          origin: 'deposit_screen'
        }
      }).catch(() => undefined);
    },
    // The state setters keep one identity for the life of the screen, so they never make a new callback.
    [depositSource.client, relayDepositError, setSlowError, setSlowStatus]
  );

  return { readBalanceOrFail, ensureBalanceCovers, depositError, settleFailedSend };
}
