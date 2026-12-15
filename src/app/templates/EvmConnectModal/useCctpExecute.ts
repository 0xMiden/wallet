import { useCallback } from 'react';

import { encodeFunctionData, Hash, isHex } from 'viem';
import { useSwitchChain, useWriteContract } from 'wagmi';

import { captureBridgeWalletScope } from 'lib/bridge/operation';
import {
  captureCctpExecution,
  recordCctpExecuteRelayJob,
  recordCctpExecutionHash,
  reserveCctpExecution
} from 'lib/bridge/providers/xreserve/manual-execute';
import { RelayRefusedError } from 'lib/evm-relay/errors';
import { buildRelayProvider, findRelaySource, type RelaySource, relayServesChain } from 'lib/evm-relay/source';
import type { RelayJobRef } from 'lib/evm-relay/types';
import { updateBridgedReceivePhase } from 'lib/miden/activity';
import { IBridgedReceiveExtraInputs, IUsdcxCctpLeg } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { revertedExecuteLeg } from 'lib/usdcx/cctp';
import { GENERIC_EXECUTOR_ABI, getUsdcxExecutorSource } from 'lib/usdcx/constant';
import { UsdcxBurnError } from 'lib/usdcx/withdrawal';
import { sendEvmContractTransaction } from 'lib/walletconnect/contract-send';
import { isNativeReownAvailable, prepareNativeSessionChain } from 'lib/walletconnect/native';
import { EvmTransactionRevertedError, waitForEvmReceipt } from 'lib/walletconnect/receipt';
import { nativeSigningErrorId } from 'lib/walletconnect/signing-error';

/** The Arc leg of an executor-route deposit: `GenericExecutor.execute` with the attested CCTP message. */
export type CctpExecute = (txId: string, sourceChainId: number, leg: IUsdcxCctpLeg) => Promise<Hash>;

/** The relay source of a deposit from a relay address of this wallet, when the relay serves `chainId`. Else null. */
function relayExecutorOf(sourceAddress: string | undefined, chainId: number): RelaySource | null {
  if (sourceAddress === undefined) return null;
  const relay = findRelaySource(sourceAddress);
  return relay !== null && relayServesChain(chainId) ? relay : null;
}

/**
 * Execute an attested CCTP message on Circle's executor on Arc from the connected EVM wallet, then record
 * the Arc transaction on the row so the reconciler asks xReserve's attestation service for it. Native Reown
 * takes calldata and returns a JSON-quoted hash; wagmi switches to Arc first and takes the typed call.
 * Save the hash before the receipt wait so status checks can resume after the popup closes.
 * A revert seen here reopens the leg (`revertedExecuteLeg`) so the user can execute again; the reconciler does the
 * same for a revert it reads later.
 */
export function useCctpExecute(): CctpExecute {
  const nativeReownAvailable = isNativeReownAvailable();
  const writeContract = useWriteContract();
  const { switchChainAsync } = useSwitchChain();

  return useCallback(
    async (txId, sourceChainId, leg) => {
      const invocationScope = captureBridgeWalletScope();
      const originalLeg = structuredClone(leg);
      const row = await Repo.transactions.get(txId);
      if (!row) throw new UsdcxBurnError('bridgeReviewChanged');
      const owned = captureCctpExecution(row, sourceChainId, originalLeg, invocationScope);
      const inputs: IBridgedReceiveExtraInputs | undefined = row?.extraInputs;
      const saved = inputs?.usdcxSource;
      const source = owned?.source ?? saved ?? getUsdcxExecutorSource(sourceChainId);
      if (source.route !== 'cctp-executor') throw new Error('The saved route has no executor');
      const { target } = source;
      const { message, attestation } = originalLeg;
      if (!isHex(message) || !isHex(attestation)) {
        throw new Error('The CCTP attestation is not available yet.');
      }
      let hash: Hash;
      let attemptId: string | undefined;
      let relayJob: RelayJobRef | undefined;
      // A deposit from the relay address executes through the relay, when the relay serves the target chain: the
      // execute is open to every caller, and the relay pays its gas. Else the connected wallet executes, as before.
      const relay = relayExecutorOf(inputs?.sourceAddress, target.chain.id);
      try {
        if (relay !== null) {
          // The attempt is reserved when the relay is about to ask for a signature, as the wallet arm does in
          // `beforeSend`: a refusal before that leaves the row free for another execute. The hook runs before each
          // signature of the send, so it reserves once.
          const reserveOnce = owned
            ? async () => {
                attemptId ??= await reserveCctpExecution(owned);
              }
            : undefined;
          hash = await buildRelayProvider(relay, target.chain.id, {
            beforeSign: reserveOnce,
            onJob: async job => {
              await recordCctpExecuteRelayJob(row, invocationScope, job, {
                chainId: target.chain.id,
                previousJob: relayJob,
                owned,
                attemptId
              });
              relayJob = job;
            }
          }).sendCalls([
            {
              to: target.executor,
              value: 0n,
              data: encodeFunctionData({
                abi: GENERIC_EXECUTOR_ABI,
                functionName: 'execute',
                args: [message, attestation]
              })
            }
          ]);
        } else {
          if (nativeReownAvailable) {
            // A session that did not approve the target chain fails here, before the wallet prompt.
            await prepareNativeSessionChain(target.chain.id);
          } else {
            await switchChainAsync({ chainId: target.chain.id });
          }
          hash = await sendEvmContractTransaction({
            nativeReownAvailable,
            writeContract: writeContract.mutateAsync,
            chainId: target.chain.id,
            address: target.executor,
            abi: GENERIC_EXECUTOR_ABI,
            functionName: 'execute',
            args: [message, attestation],
            beforeSend: owned
              ? async () => {
                  attemptId = await reserveCctpExecution(owned);
                }
              : undefined
          });
        }
        if (owned) {
          if (!attemptId) throw new Error('Circle execute attempt unavailable');
          await recordCctpExecutionHash(owned, attemptId, hash, relayJob);
        } else
          await updateBridgedReceivePhase(txId, 'delivering', {
            cctp: {
              sourceDomain: originalLeg.sourceDomain,
              executeTxHash: hash,
              ...(relayJob && { executeRelayJob: undefined })
            }
          });
      } catch (cause) {
        if (cause instanceof RelayRefusedError && cause.reason === 'no-reviewed-fee')
          throw new UsdcxBurnError('usdcxRelayExecuteNeedsSponsorship');
        if (!owned) throw cause;
        const id = nativeSigningErrorId(cause);
        throw new UsdcxBurnError(
          id ?? 'bridgeReviewChanged',
          id === 'evmChainNotApproved' || id === 'evmChainAddInvalidParams' ? { network: target.chain.name } : undefined
        );
      }
      try {
        await waitForEvmReceipt(hash, target.chain, owned !== undefined);
      } catch (error) {
        if (error instanceof EvmTransactionRevertedError) {
          await updateBridgedReceivePhase(txId, 'delivering', {
            cctp: revertedExecuteLeg(originalLeg.sourceDomain, hash)
          });
          throw error;
        }
        // Keep the saved hash if the receipt cannot be read. Circle can still confirm execution.
        if (owned) console.warn('[useCctpExecute] owned execute receipt could not be read');
        else console.warn('[useCctpExecute] execute receipt could not be read', hash, error);
      }
      return hash;
    },
    [nativeReownAvailable, switchChainAsync, writeContract]
  );
}
