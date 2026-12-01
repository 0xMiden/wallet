import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { evmToMidenMinTokenOut, MIDEN_DESTINATION_CHAIN_ID, useEpochStore } from 'lib/epoch';
import { searchEpochSendQuote } from 'lib/epoch/send-amount-search';
import type { EVMToMidenIntentParams } from 'lib/epoch/types';
import type { RelaySendFee } from 'lib/evm-relay/provider';
import { updateBridgedReceivePhase } from 'lib/miden/activity';
import type { MidenUsdc } from 'lib/remote-config/e2e-overrides';
import type { EvmUsdc } from 'lib/remote-config/values';
import type { WalletAccount } from 'lib/shared/types';
import { type BridgeReceiveFailureStep, walletRaised } from 'lib/telemetry/bridge-receive-failure';
import { prepareNativeSessionChain } from 'lib/walletconnect/native';
import { BridgeRoute } from 'screens/send-flow/types';

import { failureSource } from './deposit-errors';
import { readEpochUsdcBalance, readEthBalance } from './deposit-rpc';
import { EpochSearchSupersededError, toBaseUnits } from './deposit-screen-helpers';
import type { DepositSource } from './deposit-screen-types';
import type { EpochSendQuote } from './relay-amounts';
import { relayBridgeUnitsOrNull } from './relay-fee-reserve';
import type { useDepositErrors } from './useDepositErrors';
import type { useRelayFees } from './useRelayFees';

type EpochStore = ReturnType<typeof useEpochStore.getState>;
type DepositErrors = ReturnType<typeof useDepositErrors>;
type RelayFees = ReturnType<typeof useRelayFees>;

interface EpochDepositInput {
  depositSource: DepositSource;
  relay: boolean;
  evmAddress: string;
  midenAccount: WalletAccount;
  route: BridgeRoute;
  fastKey: string | null;
  fastNative: boolean;
  evmUsdc: EvmUsdc | null;
  midenUsdc: MidenUsdc | null;
  allocatorUrl: string | undefined;
  debouncedAmount: string;
  confirming: MutableRefObject<boolean>;
  confirmSettled: number;
  epochStatus: EpochStore['status'];
  epochFlow: EpochStore['flow'];
  epochQuote: EpochStore['quote'];
  compactWatchClosed: EpochStore['compactWatchClosed'];
  quoteEVMToMiden: EpochStore['quoteEVMToMiden'];
  executeEVMToMiden: EpochStore['executeEVMToMiden'];
  poll: EpochStore['poll'];
  resetEpoch: EpochStore['reset'];
  relayReserves: RelayFees['relayReserves'];
  relayFeeHooksOf: RelayFees['relayFeeHooksOf'];
  ensureBalanceCovers: DepositErrors['ensureBalanceCovers'];
  depositError: DepositErrors['depositError'];
}

/**
 * The Fast (Epoch) route: its quote, the poll of a started deposit and the submit. The source checks of the submit
 * (`depositSource`) are here. Both screens run it.
 */
export function useEpochDeposit({
  depositSource,
  relay,
  evmAddress,
  midenAccount,
  route,
  fastKey,
  fastNative,
  evmUsdc,
  midenUsdc,
  allocatorUrl,
  debouncedAmount,
  confirming,
  confirmSettled,
  epochStatus,
  epochFlow,
  epochQuote,
  compactWatchClosed,
  quoteEVMToMiden,
  executeEVMToMiden,
  poll,
  resetEpoch,
  relayReserves,
  relayFeeHooksOf,
  ensureBalanceCovers,
  depositError
}: EpochDepositInput) {
  // A fresh EVM→Miden reverse-quote for the current amount. The typed amount is
  // the Miden-side output (`minTokenOut`, faucet base units); the allocator
  // answers with the EVM `tokenIn` to deposit. Extracted so a failed deposit can
  // re-quote to recover (executeEVMToMiden requires status 'quoted', so without
  // this a failed attempt dead-ends until the amount is edited).
  // A relay source types what it SENDS: it searches (`searchEpochSendQuote`, at most three reverse quotes through the
  // store) for the largest amount out whose deposit is not above the typed amount. The accepted quote is the last one
  // asked for, so it is the quote that the store keeps and that `executeEVMToMiden` runs. `epochSend` is the answer for
  // one typed amount; it is null while a search runs, so nothing reads an intermediate quote as the accepted one.
  const [epochSend, setEpochSend] = useState<EpochSendQuote | null>(null);
  const epochSearchRun = useRef(0);
  const requote = useCallback(() => {
    if (!evmUsdc || !midenUsdc) return undefined;
    const base: Omit<EVMToMidenIntentParams, 'minTokenOut'> = {
      sourceChainId: evmUsdc.chainId,
      destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
      evmSourceAddress: evmAddress,
      evmTokenAddress: evmUsdc.address,
      isNative: fastNative,
      midenRecipientId: midenAccount.publicKey,
      midenFaucetId: midenUsdc.faucetId
    };
    if (relay) {
      // In `deduct` mode the search is for the typed amount less the relay fee reserve of the Epoch route. The answer
      // stays keyed by the typed text.
      const sendUnits = relayBridgeUnitsOrNull(toBaseUnits(debouncedAmount, evmUsdc.decimals), relayReserves.epoch);
      if (sendUnits === null || sendUnits <= 0n) return undefined;
      epochSearchRun.current += 1;
      const run = epochSearchRun.current;
      const sendText = debouncedAmount.trim();
      setEpochSend(null);
      const quoteThroughStore = async (receiveUnits: bigint): Promise<bigint> => {
        const params: EVMToMidenIntentParams = { ...base, minTokenOut: receiveUnits.toString() };
        await quoteEVMToMiden(params, evmAddress);
        if (run !== epochSearchRun.current) throw new EpochSearchSupersededError();
        const { status, quote } = useEpochStore.getState();
        if (status !== 'quoted' || quote === null || !('sourceChainId' in quote.params)) {
          throw new EpochSearchSupersededError();
        }
        if (quote.params.minTokenOut !== params.minTokenOut) throw new EpochSearchSupersededError();
        return BigInt(String(quote.quoteResult.tokenIn));
      };
      return searchEpochSendQuote({
        sendUnits,
        sourceDecimals: evmUsdc.decimals,
        receiveDecimals: midenUsdc.decimals,
        quote: quoteThroughStore
      })
        .then(result => {
          if (run === epochSearchRun.current)
            setEpochSend({ send: sendText, receiveUnits: result?.receiveUnits ?? null });
        })
        .catch(err => {
          // A failed quote leaves the store `failed` with its error, which the amount step shows.
          if (!(err instanceof EpochSearchSupersededError)) console.error('[EvmBridgeDepositScreen] quote failed', err);
        });
    }
    const minTokenOut = evmToMidenMinTokenOut(debouncedAmount, midenUsdc.decimals);
    if (!minTokenOut) return undefined;
    return quoteEVMToMiden({ ...base, minTokenOut }, evmAddress).catch(err =>
      console.error('[EvmBridgeDepositScreen] quote failed', err)
    );
  }, [
    debouncedAmount,
    evmAddress,
    evmUsdc,
    fastNative,
    midenAccount.publicKey,
    midenUsdc,
    quoteEVMToMiden,
    relay,
    relayReserves.epoch
  ]);

  // The store quotes through the configured allocator, which it reads itself: a move of it quotes anew.
  useEffect(() => {
    if (route !== 'epoch' || fastKey === null) return;
    // A quote resets the store's deposit state, stopping its status poll, so nothing quotes over a deposit that has
    // started. Read, not subscribed: a status change alone must never quote, or a landed quote starts another and a
    // deposit that fails is re-quoted over its error.
    const { flow, status } = useEpochStore.getState();
    if (confirming.current) return;
    if (flow === 'evm-to-miden' && (status === 'signing' || status === 'pending' || status === 'done')) return;
    // A declined quote (no amount, or one that rounds to zero faucet units) clears the last one.
    const quoting = requote();
    if (quoting === undefined) resetEpoch();
    // `confirming` keeps one identity for the life of the screen, so it never runs this effect again.
  }, [allocatorUrl, confirmSettled, confirming, debouncedAmount, requote, resetEpoch, route, fastKey]);

  useEffect(() => {
    if (compactWatchClosed || epochStatus !== 'pending' || epochFlow !== 'evm-to-miden') return;
    const id = setInterval(() => {
      poll().catch(err => console.error('[EvmBridgeDepositScreen] poll failed', err));
    }, 3000);
    return () => clearInterval(id);
  }, [compactWatchClosed, epochFlow, epochStatus, poll]);

  const quotedTokenIn = useMemo(() => {
    const raw = epochQuote?.quoteResult.tokenIn;
    if (!raw) return null;
    try {
      return BigInt(String(raw));
    } catch {
      return null;
    }
  }, [epochQuote?.quoteResult.tokenIn]);

  // Fast signs inside the store, so its balance is checked here, against the quoted deposit, fee included.
  // The Epoch SDK then signs on the Fast USDC's chain (the one it was quoted on) through the native Reown
  // provider. The provider checks the session chain too, but this check runs before the SDK starts, so the
  // row fails with the localized reconnect message and no wallet prompt opens. A relay source has no session: the
  // store sends through the relay, from the relay address that the quote names as source and sponsor.
  const handleFastBridge = useCallback(
    async (trackingTxId: string) => {
      let step: BridgeReceiveFailureStep = 'precheck_route';
      // A relay source in `deduct` mode: each relay send of the SDK (`approve`, then the deposit) pays its quoted fee,
      // at most the reserve of one relay of the review.
      let relayFeeFor: RelaySendFee | undefined;
      try {
        if (!evmUsdc || quotedTokenIn === null) throw walletRaised(new Error('The Fast route has no quoted deposit.'));
        if (depositSource.client === 'relay') {
          relayFeeFor = relayFeeHooksOf(depositSource.relay, 'epoch', evmUsdc.chainId).feeFor;
        }
        step = 'precheck_balance';
        // A native deposit is held to the quoted amount alone; a gas shortfall on top stays the wallet's to report.
        await ensureBalanceCovers(quotedTokenIn, evmUsdc.decimals, evmUsdc.chainId, () =>
          fastNative
            ? readEthBalance(evmAddress, evmUsdc.chainId)
            : readEpochUsdcBalance(evmAddress, evmUsdc.address, evmUsdc.chainId)
        );
        step = 'precheck_session_chain';
        if (depositSource.client === 'native_reown') await prepareNativeSessionChain(evmUsdc.chainId);
      } catch (err) {
        console.error('[EvmBridgeDepositScreen] Fast bridge failed', err);
        const failure = depositError(err);
        await updateBridgedReceivePhase(trackingTxId, 'failed', {
          error: failure.text,
          errorId: failure.id,
          failure: failureSource(step, err)
        }).catch(() => undefined);
        return;
      }
      await (relayFeeFor === undefined
        ? executeEVMToMiden(trackingTxId)
        : executeEVMToMiden(trackingTxId, { relayFeeFor }));
    },
    [
      depositError,
      depositSource,
      ensureBalanceCovers,
      evmAddress,
      evmUsdc,
      executeEVMToMiden,
      fastNative,
      quotedTokenIn,
      relayFeeHooksOf
    ]
  );

  return { epochSend, requote, quotedTokenIn, handleFastBridge };
}
