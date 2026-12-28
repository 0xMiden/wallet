import { type Dispatch, type SetStateAction, useCallback } from 'react';

import { type Address, EIP1193Provider, parseUnits, toHex } from 'viem';
import type { useSwitchChain, useWriteContract } from 'wagmi';

import { AGGLAYER_BRIDGE_ABI, midenAddrToEvmAddr } from 'lib/agglayer';
import type { BatchCall } from 'lib/evm-relay/batch';
import { buildRelayProvider } from 'lib/evm-relay/source';
import { updateBridgedReceivePhase } from 'lib/miden/activity';
import { hapticMedium } from 'lib/mobile/haptics';
import type { AgglayerRecoveryConfig } from 'lib/remote-config/schema';
import type { EvmUsdc } from 'lib/remote-config/values';
import type { WalletAccount } from 'lib/shared/types';
import { type BridgeReceiveFailureStep, walletRaised } from 'lib/telemetry/bridge-receive-failure';
import { ERC20_APPROVE_ABI } from 'lib/usdcx/constant';
import { EVM_CHAIN_DEFINITIONS } from 'lib/walletconnect/config';
import { readNativeFeeFields } from 'lib/walletconnect/fees';
import { NativeReown, prepareNativeSessionChain, unwrapNativeResult } from 'lib/walletconnect/native';
import { EvmTransactionRevertedError, readEvmErc20Allowance, waitForEvmReceipt } from 'lib/walletconnect/receipt';

import { readEpochUsdcBalance, readErc20Balance, readErc20Decimals, readEthBalance } from './deposit-rpc';
import { ALLOWANCE_READ_FAILED, isValidAmount } from './deposit-screen-helpers';
import type { DepositError, DepositSource, SlowBridgeStatus } from './deposit-screen-types';
import type { DepositToken, OfferedErc20 } from './deposit-token';
import { approvalThresholdOf } from './relay-arrival-fee';
import { agglayerBridgeArgs, agglayerBridgeCalls } from './relay-fee-estimate';
import type { useDepositErrors } from './useDepositErrors';
import type { useRelayFees } from './useRelayFees';

type DepositErrors = ReturnType<typeof useDepositErrors>;
type RelayFees = ReturnType<typeof useRelayFees>;

interface AgglayerDepositInput {
  depositSource: DepositSource;
  walletProvider: EIP1193Provider | undefined;
  writeContract: ReturnType<typeof useWriteContract>;
  switchChainAsync: ReturnType<typeof useSwitchChain>['switchChainAsync'];
  evmAddress: string;
  midenAccount: WalletAccount;
  token: DepositToken;
  fastKey: string | null;
  evmUsdc: EvmUsdc | null;
  erc20: OfferedErc20 | null;
  erc20Picked: boolean;
  agglayerChainId: number | undefined;
  agglayerRecovery: AgglayerRecoveryConfig | undefined;
  slowSourceDecimals: number;
  bridgeAmounts: RelayFees['bridgeAmounts'];
  relayReserves: RelayFees['relayReserves'];
  relayFeeHooksOf: RelayFees['relayFeeHooksOf'];
  ensureBalanceCovers: DepositErrors['ensureBalanceCovers'];
  depositError: DepositErrors['depositError'];
  settleFailedSend: DepositErrors['settleFailedSend'];
  setSlowStatus: Dispatch<SetStateAction<SlowBridgeStatus>>;
  setSlowError: Dispatch<SetStateAction<DepositError | null>>;
  setAwaitingNextConfirmation: Dispatch<SetStateAction<boolean>>;
  /** Throws when the connected external wallet is not the one the deposit was reviewed with. */
  assertReviewedEvmWallet: (allowDisconnected?: boolean) => Promise<void>;
}

/**
 * The Slow (Agglayer) route: the submit of native ETH or an ERC-20 to the AggLayer bridge. The source checks of the
 * submit (`depositSource`) are here. Both screens run it.
 */
export function useAgglayerDeposit({
  depositSource,
  walletProvider,
  writeContract,
  switchChainAsync,
  evmAddress,
  midenAccount,
  token,
  fastKey,
  evmUsdc,
  erc20,
  erc20Picked,
  agglayerChainId,
  agglayerRecovery,
  slowSourceDecimals,
  bridgeAmounts,
  relayReserves,
  relayFeeHooksOf,
  ensureBalanceCovers,
  depositError,
  settleFailedSend,
  setSlowStatus,
  setSlowError,
  setAwaitingNextConfirmation,
  assertReviewedEvmWallet
}: AgglayerDepositInput) {
  // What the Agglayer route bridges: the typed amount, less the relay fee reserve in `deduct` mode.
  const agglayerAmount = bridgeAmounts.agglayer;
  const handleSlowBridge = useCallback(
    async (trackingTxId: string) => {
      if (!isValidAmount(agglayerAmount) || (depositSource.client === 'wagmi' && !walletProvider)) {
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
      let depositHash: `0x${string}` | undefined;
      try {
        await assertReviewedEvmWallet();
        // AggLayer bridges any asset: native ETH rides as `msg.value` with the zero
        // token address; an ERC-20 is approved to the bridge first, unless its allowance
        // already covers the deposit, and then bridged with its own address and no value.
        const isNative = token === 'ETH';
        if (fastKey !== null && (fastKey !== 'USDC' || !evmUsdc || evmUsdc.chainId !== agglayerChainId)) {
          throw walletRaised(new Error('The bridge config has no supported token for AggLayer on this chain.'));
        }
        if (erc20Picked && !erc20) {
          throw walletRaised(new Error('The bridge does not list this token on this chain.'));
        }
        // The L1 bridge the config names, and the Miden rollup id its bridge account reports.
        if (!agglayerChainId) throw walletRaised(new Error('AggLayer chain is not configured'));
        const chain = EVM_CHAIN_DEFINITIONS.find(chain => chain.id === agglayerChainId);
        if (!chain) throw walletRaised(new Error('AggLayer chain is not supported'));
        const captured = agglayerRecovery;
        if (!captured) throw walletRaised(new Error('AggLayer route is not configured'));
        const { contractAddress, rollupId } = captured;
        // An offered token's decimals may be an indexer's; the contract's own decide the amount sent.
        if (erc20 && (await readErc20Decimals(erc20.contractAddress, agglayerChainId)) !== erc20.decimals) {
          throw walletRaised(new Error('The token contract reports other decimals than the wallet offered it at.'));
        }
        const sourceDecimals = slowSourceDecimals;
        const amountInBaseUnits = parseUnits(agglayerAmount.trim(), sourceDecimals);
        const tokenAddress: `0x${string}` = (() => {
          if (isNative) return '0x0000000000000000000000000000000000000000';
          if (erc20) return erc20.contractAddress;
          return evmUsdc?.address ?? '0x0000000000000000000000000000000000000000';
        })();
        const bridgeInput = {
          bridge: contractAddress,
          rollupId,
          destination: midenAddrToEvmAddr(midenAccount.publicKey),
          token: tokenAddress,
          amount: amountInBaseUnits,
          native: isNative
        };
        const args = agglayerBridgeArgs(bridgeInput);
        step = 'precheck_balance';
        // ETH is held to the deposit alone; a gas shortfall on top stays the wallet's to report.
        const coversDeposit = () =>
          ensureBalanceCovers(amountInBaseUnits, sourceDecimals, agglayerChainId, () => {
            if (isNative) return readEthBalance(evmAddress, agglayerChainId);
            if (erc20) return readErc20Balance(evmAddress, tokenAddress, agglayerChainId);
            return readEpochUsdcBalance(evmAddress, tokenAddress, agglayerChainId);
          });
        await coversDeposit();
        // Native Reown signs on the AggLayer chain: a session that did not approve it fails here, before any
        // wallet prompt, instead of with the Sign SDK's "Invalid permissions for call.". It comes after the
        // balance check because adding and switching the chain is itself a wallet prompt.
        step = 'precheck_session_chain';
        await assertReviewedEvmWallet();
        if (depositSource.client === 'native_reown') await prepareNativeSessionChain(agglayerChainId);
        step = 'precheck_allowance';
        // An allowance that covers the deposit needs no approval: no second prompt, gas or receipt,
        // and `approve` would replace a larger allowance with this amount.
        // A failed or timed-out read fails the deposit before any wallet prompt: the approve's own
        // receipt wait would use the same RPC.
        // A relay deposit in `deduct` mode compares with the typed amount (the deposit and its relay fees): the fee
        // quote of the batch was made with that rule (`priceRelayArrival`), and the batch must have the same calls.
        const needsApproval =
          !isNative &&
          (await readEvmErc20Allowance(
            tokenAddress,
            evmAddress as `0x${string}`,
            contractAddress,
            agglayerChainId
          ).catch((cause: unknown) => {
            throw walletRaised(new Error(ALLOWANCE_READ_FAILED, { cause }));
          })) < approvalThresholdOf(amountInBaseUnits, relayReserves.agglayer);

        // Each call is encoded once for every source: the relay sends the two in one batch, an external wallet asks
        // for each one in its own prompt.
        const approveArgs: readonly [`0x${string}`, bigint] = [contractAddress, amountInBaseUnits];
        const { approveCall, depositCall } = agglayerBridgeCalls(bridgeInput, needsApproval);

        let hash: `0x${string}`;
        switch (depositSource.client) {
          case 'relay': {
            // One batch holds the approval and the deposit, so there is no second prompt to wait for. The job is on
            // the row before the POST, so a lost answer leaves a job to follow. Each signature checks the balance again.
            // In `deduct` mode the batch pays its quoted fee, at most the reserve of the review.
            step = 'wallet_deposit';
            const provider = buildRelayProvider(depositSource.relay, agglayerChainId, {
              beforeSign: async () => {
                step = 'precheck_balance';
                await coversDeposit();
                step = 'wallet_deposit';
              },
              onJob: job => updateBridgedReceivePhase(trackingTxId, 'submitting', { relayJob: job }),
              ...relayFeeHooksOf(depositSource.relay, 'agglayer', agglayerChainId)
            });
            hash = await provider.sendCalls(approveCall === null ? [depositCall] : [approveCall, depositCall]);
            break;
          }
          case 'native_reown': {
            const sendNative = async (call: BatchCall) => {
              const feeFields = await readNativeFeeFields(agglayerChainId);
              await assertReviewedEvmWallet();
              return NativeReown.sendTransaction({
                chainId: agglayerChainId,
                from: evmAddress,
                to: call.to,
                value: toHex(call.value),
                data: call.data,
                ...feeFields
              });
            };
            if (approveCall !== null) {
              step = 'wallet_approve';
              const approval = await sendNative(approveCall);
              setAwaitingNextConfirmation(true);
              step = 'approve_receipt';
              await waitForEvmReceipt(unwrapNativeResult(approval.hash) as `0x${string}`, chain);
            }
            step = 'wallet_deposit';
            const result = await sendNative(depositCall);
            hash = unwrapNativeResult(result.hash) as `0x${string}`;
            break;
          }
          case 'wagmi':
          default: {
            // Pin the target chain so wagmi/viem assert the wallet's ACTIVE chain is
            // Sepolia before broadcasting. The WC session namespace declares Sepolia,
            // but the wallet's active chain can be anything (often mainnet); without
            // this a payable `bridgeAsset` would broadcast real ETH on the wrong chain
            // to a Sepolia-only address. The Fast/Epoch path guards this same case in
            // executeEVMToMiden; the native branch above already pins DEFAULT_CHAIN_ID.
            // A USDCx deposit switches the wallet to Arc or Base, so switch it back first.
            // wagmi takes the typed call: the same target, arguments and value as the encoded one.
            step = 'precheck_session_chain';
            await assertReviewedEvmWallet();
            await switchChainAsync({ chainId: agglayerChainId });
            if (approveCall !== null) {
              step = 'wallet_approve';
              await assertReviewedEvmWallet();
              const approvalHash = await writeContract.mutateAsync({
                account: evmAddress as Address,
                chainId: agglayerChainId,
                abi: ERC20_APPROVE_ABI,
                address: approveCall.to,
                functionName: 'approve',
                args: approveArgs
              });
              setAwaitingNextConfirmation(true);
              step = 'approve_receipt';
              await waitForEvmReceipt(approvalHash, chain);
            }
            step = 'wallet_deposit';
            await assertReviewedEvmWallet();
            hash = await writeContract.mutateAsync({
              account: evmAddress as Address,
              chainId: agglayerChainId,
              abi: AGGLAYER_BRIDGE_ABI,
              address: depositCall.to,
              functionName: 'bridgeAsset',
              args,
              value: depositCall.value
            });
            break;
          }
        }

        // The bridge prompt has been answered; what follows is a chain wait, not a wallet wait.
        setAwaitingNextConfirmation(false);
        step = 'deposit_receipt';
        depositHash = hash;

        await updateBridgedReceivePhase(trackingTxId, 'submitting', { evmTxHash: hash });
        await waitForEvmReceipt(hash, chain);
        await updateBridgedReceivePhase(trackingTxId, 'delivering', { evmTxHash: hash });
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
        await settleFailedSend(trackingTxId, err, step, depositError, 'Agglayer');
      }
    },
    // The state setters keep one identity for the life of the screen, so they never make a new callback.
    [
      agglayerRecovery,
      agglayerAmount,
      agglayerChainId,
      assertReviewedEvmWallet,
      depositError,
      depositSource,
      ensureBalanceCovers,
      erc20,
      erc20Picked,
      evmAddress,
      evmUsdc,
      fastKey,
      midenAccount.publicKey,
      relayFeeHooksOf,
      relayReserves.agglayer,
      setAwaitingNextConfirmation,
      setSlowError,
      setSlowStatus,
      settleFailedSend,
      slowSourceDecimals,
      switchChainAsync,
      token,
      walletProvider,
      writeContract
    ]
  );

  return { agglayerAmount, handleSlowBridge };
}
