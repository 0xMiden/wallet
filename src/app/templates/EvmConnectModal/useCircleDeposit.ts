import { type Dispatch, type MutableRefObject, type SetStateAction, useCallback, useEffect, useState } from 'react';

import type { TFunction } from 'i18next';
import { type Address, EIP1193Provider, formatUnits, Hash, isAddress, parseUnits } from 'viem';
import type { useSwitchChain, useWriteContract } from 'wagmi';

import type { BatchCall } from 'lib/evm-relay/batch';
import { buildRelayProvider, type RelaySource } from 'lib/evm-relay/source';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { updateBridgedReceivePhase } from 'lib/miden/activity';
import { hapticMedium } from 'lib/mobile/haptics';
import { useQuoteClock } from 'lib/prices/use-quote-clock';
import type { WalletAccount } from 'lib/shared/types';
import { type BridgeReceiveFailureStep, walletRaised } from 'lib/telemetry/bridge-receive-failure';
import {
  CIRCLE_USDC_DECIMALS,
  ERC20_APPROVE_ABI,
  TOKEN_MESSENGER_WITH_FEES_ABI,
  type UsdcxExecutorSource,
  type UsdcxSourceChain,
  XRESERVE_ABI
} from 'lib/usdcx/constant';
import {
  isUsdcxDomainNotRegisteredError,
  runUsdcxDeposit,
  type UsdcxDepositFacts,
  type UsdcxSigner
} from 'lib/usdcx/deposit';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import {
  buildExecutorBurnIntent,
  isUsdcxExecutorBalanceTooLowError,
  isUsdcxForwardQuoteUnavailableError,
  quoteExecutorBurn,
  runUsdcxExecutorDeposit,
  type UsdcxBurnFacts,
  type UsdcxExecutorSigner
} from 'lib/usdcx/executor';
import { getChain } from 'lib/walletconnect/config';
import { sendEvmContractTransaction } from 'lib/walletconnect/contract-send';
import { prepareNativeSessionChain } from 'lib/walletconnect/native';
import { EvmTransactionRevertedError, waitForEvmReceipt } from 'lib/walletconnect/receipt';
import { BridgeRoute } from 'screens/send-flow/types';

import { usdcxFailureStep } from './deposit-errors';
import { readCircleUsdcAllowance, readCircleUsdcBalance, readRemoteDomainRegistered } from './deposit-rpc';
import {
  type ArrivalBurn,
  currentUsdcxQuoteOf,
  isValidAmount,
  preparedCircleBurnOf,
  type UsdcxDisplayQuote,
  usdcxDeadlineOf,
  usdcxDepositAmountOf,
  usdcxQuoteStateOf
} from './deposit-screen-helpers';
import type { DepositError, DepositSource, SlowBridgeStatus } from './deposit-screen-types';
import type { RelayRoute } from './relay-deposit-record';
import { executorDepositCalls, xReserveDepositCalls } from './relay-fee-estimate';
import type { useDepositErrors } from './useDepositErrors';
import type { useRelayFees } from './useRelayFees';

type DepositErrors = ReturnType<typeof useDepositErrors>;
type RelayFees = ReturnType<typeof useRelayFees>;

interface CircleDepositInput {
  t: TFunction;
  depositSource: DepositSource;
  relay: boolean;
  nativeReownAvailable: boolean;
  walletProvider: EIP1193Provider | undefined;
  writeContract: ReturnType<typeof useWriteContract>;
  switchChainAsync: ReturnType<typeof useSwitchChain>['switchChainAsync'];
  evmAddress: string;
  midenAccount: WalletAccount;
  route: BridgeRoute;
  relayRoute: RelayRoute;
  tokenLabel: string;
  usdcxSource: UsdcxSourceChain | undefined;
  usdcxExecutorRoute: boolean;
  /** Circle's executor route gives a display quote for Circle's USDC while Circle's route is available. */
  canQuoteUsdcx: boolean;
  debouncedUsdcxAmount: string;
  confirming: MutableRefObject<boolean>;
  confirmSettled: number;
  /** Throws when the connected external wallet is not the one the deposit was reviewed with. */
  assertReviewedEvmWallet: (allowDisconnected?: boolean) => Promise<void>;
  bridgeAmounts: RelayFees['bridgeAmounts'];
  arrivalCircleBurn: RelayFees['arrivalCircleBurn'];
  relayFeeHooksOf: RelayFees['relayFeeHooksOf'];
  ensureBalanceCovers: DepositErrors['ensureBalanceCovers'];
  readBalanceOrFail: DepositErrors['readBalanceOrFail'];
  depositError: DepositErrors['depositError'];
  settleFailedSend: DepositErrors['settleFailedSend'];
  setSlowStatus: Dispatch<SetStateAction<SlowBridgeStatus>>;
  setSlowError: Dispatch<SetStateAction<DepositError | null>>;
  setAwaitingNextConfirmation: Dispatch<SetStateAction<boolean>>;
}

/**
 * The Circle (USDCx) route: the display quote of Circle's fee, the burn quoted at arrival, and the submit through
 * xReserve or Circle's executor. The source checks of the submit (`depositSource`) are here. Both screens run it.
 */
export function useCircleDeposit({
  t,
  depositSource,
  relay,
  nativeReownAvailable,
  walletProvider,
  writeContract,
  switchChainAsync,
  evmAddress,
  midenAccount,
  route,
  relayRoute,
  tokenLabel,
  usdcxSource,
  usdcxExecutorRoute,
  canQuoteUsdcx,
  debouncedUsdcxAmount,
  confirming,
  confirmSettled,
  assertReviewedEvmWallet,
  bridgeAmounts,
  arrivalCircleBurn,
  relayFeeHooksOf,
  ensureBalanceCovers,
  readBalanceOrFail,
  depositError,
  settleFailedSend,
  setSlowStatus,
  setSlowError,
  setAwaitingNextConfirmation
}: CircleDepositInput) {
  // The burn of a pending relay deposit on the executor route in `sponsor` mode, quoted when its funds arrived.
  const [arrivalBurn, setArrivalBurn] = useState<ArrivalBurn | null>(null);
  // Circle's display quote of a forwarded executor-route burn, shown on the route card. The burn fetches its own
  // signed quote immediately before signing.
  const [usdcxQuote, setUsdcxQuote] = useState<UsdcxDisplayQuote>();
  // The amount whose display quote Circle refused, which the relay amount step says.
  const [usdcxQuoteFailedFor, setUsdcxQuoteFailedFor] = useState<string | null>(null);
  const currentUsdcxQuote = currentUsdcxQuoteOf(canQuoteUsdcx, usdcxQuote, {
    source: usdcxSource,
    sender: evmAddress,
    recipient: midenAccount.publicKey,
    amount: bridgeAmounts.usdcx
  });
  const usdcxDeadline = usdcxDeadlineOf(currentUsdcxQuote);
  useQuoteClock(usdcxDeadline);
  const usdcxQuoteState = usdcxQuoteStateOf(canQuoteUsdcx, currentUsdcxQuote, usdcxDeadline, Date.now());
  const usdcxQuotedFeeUnits = usdcxQuoteState.feeUnits;
  const usdcxQuotedFee =
    usdcxQuotedFeeUnits === undefined
      ? undefined
      : formatAmountDisplay(usdcxQuotedFeeUnits, { decimals: CIRCLE_USDC_DECIMALS, formatting: 'exact' });

  useEffect(() => {
    setUsdcxQuoteFailedFor(null);
    if (
      !canQuoteUsdcx ||
      !usdcxSource ||
      usdcxSource.route !== 'cctp-executor' ||
      !debouncedUsdcxAmount ||
      !isAddress(evmAddress) ||
      confirming.current
    ) {
      return;
    }
    const source = usdcxSource;
    const scope = {
      source,
      sender: evmAddress,
      recipient: midenAccount.publicKey,
      amount: debouncedUsdcxAmount
    };
    setUsdcxQuote(scope);
    let cancelled = false;
    (async () => {
      try {
        const recipient = usdcxRemoteRecipientFor(scope.recipient);
        const quote = await quoteExecutorBurn(
          source,
          buildExecutorBurnIntent(scope.amount, source, recipient, scope.sender)
        );
        if (!cancelled) setUsdcxQuote({ ...scope, fee: quote.feeTotalAmount, expiresAt: quote.expiresAt });
      } catch (err) {
        if (!cancelled) setUsdcxQuote({ ...scope, fee: 'unavailable' });
        console.warn('[EvmBridgeDepositScreen] USDCx fee quote failed', err);
        if (!cancelled) setUsdcxQuoteFailedFor(scope.amount);
      }
    })();
    return () => {
      cancelled = true;
    };
    // `confirming` keeps one identity for the life of the screen.
  }, [
    canQuoteUsdcx,
    confirming,
    confirmSettled,
    usdcxSource,
    debouncedUsdcxAmount,
    evmAddress,
    midenAccount.publicKey
  ]);

  // The route step holds an amount its displayed fee takes past the balance in the words the deposit refuses it with.
  const usdcxFeeAboveBalanceMessage = useCallback(
    ({ needed, fee, balance }: { needed: bigint; fee: bigint; balance: bigint }): string =>
      t('usdcxDepositFeeAboveBalance', {
        // Exact: a one-unit shortfall must read as one, and the fee is the one Circle quoted.
        total: formatAmountDisplay(needed, { decimals: CIRCLE_USDC_DECIMALS, formatting: 'exact' }),
        fee: formatAmountDisplay(fee, { decimals: CIRCLE_USDC_DECIMALS, formatting: 'exact' }),
        balance: formatAmountDisplay(balance, { decimals: CIRCLE_USDC_DECIMALS, formatting: 'exact' }),
        token: tokenLabel,
        network: (usdcxSource && getChain(usdcxSource.chain.id)?.name) ?? ''
      }),
    [t, tokenLabel, usdcxSource]
  );
  // The USDCx refusals that stop a deposit before any wallet prompt get their own words.
  const usdcxDepositError = useCallback(
    (err: unknown): DepositError => {
      if (isUsdcxDomainNotRegisteredError(err)) {
        return { id: 'usdcxDomainNotRegistered', text: t('usdcxDomainNotRegistered') };
      }
      if (isUsdcxForwardQuoteUnavailableError(err)) {
        return { id: 'usdcxForwardQuoteUnavailable', text: t('usdcxForwardQuoteUnavailable') };
      }
      if (isUsdcxExecutorBalanceTooLowError(err)) {
        return { id: 'usdcxDepositFeeAboveBalance', text: usdcxFeeAboveBalanceMessage(err) };
      }
      return depositError(err);
    },
    [t, depositError, usdcxFeeAboveBalanceMessage]
  );

  // What the Circle route deposits or burns: the typed amount, but for a relay source on the executor route the burn that
  // leaves Circle's fee (quoted at arrival) inside the typed amount. On the other routes it is what they bridge.
  // In `deduct` mode the amount is first less the relay fee reserve of the route (`bridgeAmounts`).
  const usdcxDepositAmount =
    arrivalCircleBurn === undefined
      ? usdcxDepositAmountOf(bridgeAmounts[relayRoute], route, relay, usdcxExecutorRoute, arrivalBurn)
      : formatUnits(arrivalCircleBurn.intent.value, CIRCLE_USDC_DECIMALS);

  const handleUsdcxDeposit = useCallback(
    async (trackingTxId: string) => {
      if (!isValidAmount(usdcxDepositAmount) || (depositSource.client === 'wagmi' && !walletProvider)) {
        const message = 'The connected EVM wallet provider is unavailable.';
        setSlowError({ text: message, id: 'raw_bridge_deposit_failed' });
        setSlowStatus('failed');
        await updateBridgedReceivePhase(trackingTxId, 'failed', {
          error: message,
          errorId: 'raw_bridge_deposit_failed',
          failure: { step: 'provider_unavailable', origin: 'deposit_screen' }
        });
        return;
      }

      hapticMedium();
      setSlowStatus('signing');
      setSlowError(null);

      // The step a failure is reported at, moved on as the deposit enters each one.
      let step: BridgeReceiveFailureStep = 'precheck_route';
      // Native Reown takes calldata and returns a JSON-quoted hash; wagmi takes
      // the typed call. Both pin the source chain before broadcasting.
      if (!usdcxSource) throw new Error('USDCx source is not configured');
      const { usdc: circleUsdcAddress, chain: usdcxChain } = usdcxSource;
      const usdcxSigner = {
        nativeReownAvailable,
        writeContract: (variables: Parameters<typeof writeContract.mutateAsync>[0]) =>
          writeContract.mutateAsync({ ...variables, account: evmAddress as Address }),
        chainId: usdcxChain.id,
        from: evmAddress,
        beforeSend: assertReviewedEvmWallet
      };
      // A signed approval is always followed by another wallet prompt: a second approval or the deposit or burn.
      const approve = async (spender: `0x${string}`, value: bigint): Promise<Hash> => {
        step = 'wallet_approve';
        const hash = await sendEvmContractTransaction({
          ...usdcxSigner,
          address: circleUsdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: 'approve',
          args: [spender, value]
        });
        setAwaitingNextConfirmation(true);
        step = 'approve_receipt';
        return hash;
      };
      // The deposit or burn is the last prompt; what follows is a chain wait, not a wallet wait.
      const lastPrompt = async (prompt: Promise<Hash>): Promise<Hash> => {
        step = 'wallet_deposit';
        const hash = await prompt;
        setAwaitingNextConfirmation(false);
        return hash;
      };
      const readBalance = () => readCircleUsdcBalance(evmAddress, usdcxSource);
      // The relay calls are the wallet's calls, encoded: an approval of Circle's USDC, then the deposit or the burn.
      // The relay sends the approval (when it is necessary) and the deposit or burn in one batch, so there is no second
      // prompt to wait for. The job is on the row before the POST, with what the row records with the hash, so a lost
      // answer leaves a job to follow. Each signature checks again that the address holds `spend`.
      const relaySend = (
        relay: RelaySource,
        calls: BatchCall[],
        spend: bigint,
        facts: UsdcxDepositFacts | UsdcxBurnFacts
      ): Promise<Hash> => {
        step = 'wallet_deposit';
        const provider = buildRelayProvider(relay, usdcxChain.id, {
          beforeSign: async () => {
            step = 'precheck_balance';
            await ensureBalanceCovers(spend, CIRCLE_USDC_DECIMALS, usdcxChain.id, readBalance);
            step = 'wallet_deposit';
          },
          onJob: job => updateBridgedReceivePhase(trackingTxId, 'submitting', { relayJob: job, ...facts }),
          // In `deduct` mode the batch pays its quoted fee, at most the reserve of the review.
          ...relayFeeHooksOf(relay, 'usdcx', usdcxChain.id)
        });
        return provider.sendCalls(calls);
      };
      // A signer with a batch method gets only batch calls, so the relay never sends one call of the pair alone.
      const relayBatchOnly = (): Promise<Hash> =>
        Promise.reject(new Error('The relay sends the approval and the deposit in one batch.'));
      const xReserveSigner = (xReserve: `0x${string}`): UsdcxSigner => {
        switch (depositSource.client) {
          case 'relay': {
            const { relay } = depositSource;
            return {
              approve: relayBatchOnly,
              depositToRemote: relayBatchOnly,
              approveAndDepositToRemote: (approval, args, facts) => {
                const [value] = args;
                return relaySend(
                  relay,
                  xReserveDepositCalls(circleUsdcAddress, xReserve, args, approval),
                  value,
                  facts
                );
              }
            };
          }
          case 'native_reown':
          case 'wagmi':
          default:
            return {
              approve,
              depositToRemote: args =>
                lastPrompt(
                  sendEvmContractTransaction({
                    ...usdcxSigner,
                    address: xReserve,
                    abi: XRESERVE_ABI,
                    functionName: 'depositToRemote',
                    args
                  })
                )
            };
        }
      };
      const executorSigner = (source: UsdcxExecutorSource): UsdcxExecutorSigner => {
        switch (depositSource.client) {
          case 'relay': {
            const { relay } = depositSource;
            return {
              approve: relayBatchOnly,
              depositForBurnWithHookAndFees: relayBatchOnly,
              // The burn pulls the amount and Circle's fee, so the address must hold both.
              approveAndBurn: (approval, args, facts) => {
                const [value] = args;
                const spend = value + BigInt(facts.cctp.forwardFee);
                return relaySend(relay, executorDepositCalls(source, args, approval), spend, facts);
              }
            };
          }
          case 'native_reown':
          case 'wagmi':
          default:
            return {
              approve,
              depositForBurnWithHookAndFees: args =>
                lastPrompt(
                  sendEvmContractTransaction({
                    ...usdcxSigner,
                    address: source.tokenMessengerWithFees,
                    abi: TOKEN_MESSENGER_WITH_FEES_ABI,
                    functionName: 'depositForBurnWithHookAndFees',
                    args
                  })
                )
            };
        }
      };

      let depositHash: string | undefined;
      try {
        await assertReviewedEvmWallet();
        // Encoded inside the try so an id the faucet cannot mint to fails the row
        // instead of throwing out of the flow.
        const recipient = usdcxRemoteRecipientFor(midenAccount.publicKey);
        if (!isAddress(evmAddress)) throw walletRaised(new Error(`Invalid EVM address: ${evmAddress}`));
        step = 'precheck_balance';
        await ensureBalanceCovers(
          parseUnits(usdcxDepositAmount.trim(), CIRCLE_USDC_DECIMALS),
          CIRCLE_USDC_DECIMALS,
          usdcxChain.id,
          readBalance
        );
        // Native Reown signs on the source chain: a session that did not approve it fails here, before the first
        // wallet prompt, instead of with the Sign SDK's "Invalid permissions for call.". wagmi switches the wallet to
        // the source chain. The relay has no session and no wallet chain: it sends on the chain it is built for.
        step = 'precheck_session_chain';
        await assertReviewedEvmWallet();
        switch (depositSource.client) {
          case 'native_reown':
            await prepareNativeSessionChain(usdcxChain.id);
            break;
          case 'wagmi':
            await switchChainAsync({ chainId: usdcxChain.id });
            break;
          case 'relay':
          default:
            break;
        }
        const readAllowance = (spender: `0x${string}`) => {
          step = 'precheck_allowance';
          return readCircleUsdcAllowance(evmAddress, spender, usdcxSource);
        };
        const waitForReceipt = (hash: Hash) => waitForEvmReceipt(hash, usdcxChain);
        const updatePhase: typeof updateBridgedReceivePhase = async (txId, phase, details) => {
          depositHash = details?.evmTxHash ?? depositHash;
          // A recorded hash is a signed deposit, so what is left is its receipt.
          if (depositHash !== undefined) step = 'deposit_receipt';
          await updateBridgedReceivePhase(txId, phase, details);
        };
        step = 'precheck_route';
        switch (usdcxSource.route) {
          case 'xreserve': {
            const { xReserve } = usdcxSource;
            await runUsdcxDeposit(trackingTxId, usdcxDepositAmount, recipient, {
              sourceChainId: usdcxChain.id,
              source: usdcxSource,
              signer: xReserveSigner(xReserve),
              isRemoteDomainRegistered: remoteDomain => {
                step = 'precheck_domain';
                return readRemoteDomainRegistered(remoteDomain, xReserve, usdcxChain.id);
              },
              readAllowance,
              waitForReceipt,
              updatePhase
            });
            break;
          }
          case 'cctp-executor': {
            // The burn mints to Circle's executor on Arc, which deposits into Arc's xReserve; the registration
            // check therefore reads Arc's xReserve, where the deposit lands.
            const { target } = usdcxSource;
            // A relay source burns the typed amount less Circle's fee, so the burn and the fee fit in what it sent. It
            // signs the plan of the arrival, and asks Circle for no other quote.
            await runUsdcxExecutorDeposit(trackingTxId, usdcxDepositAmount, recipient, {
              source: usdcxSource,
              depositor: evmAddress,
              signer: executorSigner(usdcxSource),
              preparedBurn: preparedCircleBurnOf(arrivalCircleBurn, arrivalBurn),
              isRemoteDomainRegistered: remoteDomain => {
                step = 'precheck_domain';
                return readRemoteDomainRegistered(remoteDomain, target.xReserve, target.chain.id);
              },
              readAllowance,
              readBalance: () => {
                step = 'precheck_balance';
                return readBalanceOrFail(usdcxChain.id, readBalance);
              },
              waitForReceipt,
              updatePhase
            });
            break;
          }
        }
        setSlowStatus('submitted');
      } catch (err) {
        setAwaitingNextConfirmation(false);
        if (depositHash && !(err instanceof EvmTransactionRevertedError)) {
          // Keep the deposit open for background checks when its receipt cannot be read.
          await updateBridgedReceivePhase(trackingTxId, 'submitting', { evmTxHash: depositHash }).catch(
            () => undefined
          );
          setSlowStatus('submitted');
          return;
        }
        await settleFailedSend(trackingTxId, err, usdcxFailureStep(err, step), usdcxDepositError, 'USDCx');
      }
    },
    // The state setters keep one identity for the life of the screen, so they never make a new callback.
    [
      arrivalBurn,
      arrivalCircleBurn,
      assertReviewedEvmWallet,
      depositSource,
      ensureBalanceCovers,
      evmAddress,
      midenAccount.publicKey,
      nativeReownAvailable,
      readBalanceOrFail,
      relayFeeHooksOf,
      setAwaitingNextConfirmation,
      setSlowError,
      setSlowStatus,
      settleFailedSend,
      switchChainAsync,
      usdcxDepositAmount,
      usdcxDepositError,
      usdcxSource,
      walletProvider,
      writeContract
    ]
  );

  return {
    arrivalBurn,
    setArrivalBurn,
    usdcxQuoteFailedFor,
    usdcxQuotedFeeUnits,
    usdcxQuotedFee,
    usdcxQuotePending: usdcxQuoteState.pending,
    usdcxQuoteUnavailable: usdcxQuoteState.unavailable,
    usdcxFeeAboveBalanceMessage,
    usdcxDepositAmount,
    handleUsdcxDeposit
  };
}
