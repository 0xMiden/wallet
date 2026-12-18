import useSWR from 'swr';

import type { BatchCall } from 'lib/evm-relay/batch';
import type { EvmAddress } from 'lib/remote-config/schema';
import type { UsdcxSourceChain } from 'lib/usdcx/constant';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import { buildDepositForBurnWithHookAndFeesArgs, buildExecutorBurnIntent, quoteExecutorBurn } from 'lib/usdcx/executor';

import { executorDepositCalls } from './relay-fee-estimate';

const SAMPLE_BURN_AMOUNT = '0.001';

/** Get Circle's signed fee for the sample that the relay simulates with its own USDC. */
export function useCircleRelayEstimateCalls(
  source: UsdcxSourceChain | undefined,
  executor: EvmAddress | undefined,
  midenAccountId: string,
  enabled: boolean,
  resetKey = 0
): { calls: readonly BatchCall[] | undefined; pending: boolean } {
  const target = enabled && source?.route === 'cctp-executor' && executor !== undefined ? { source, executor } : null;
  const { data, error, isLoading, isValidating } = useSWR(
    target === null ? null : ['circle-relay-estimate', target.source, target.executor, midenAccountId, resetKey],
    target === null
      ? null
      : async () => {
          const { source, executor } = target;
          const recipient = usdcxRemoteRecipientFor(midenAccountId);
          const intent = buildExecutorBurnIntent(SAMPLE_BURN_AMOUNT, source, recipient, executor);
          const quote = await quoteExecutorBurn(source, intent);
          const args = buildDepositForBurnWithHookAndFeesArgs(source, intent, quote, executor);
          return executorDepositCalls(source, args, {
            spender: source.tokenMessengerWithFees,
            value: intent.value + quote.feeTotalAmount
          });
        },
    // Revalidate on every mount or resetKey change so expired signed quotes are never reused from SWR's cache.
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateOnMount: true,
      dedupingInterval: 0,
      shouldRetryOnError: false
    }
  );
  return {
    calls: error !== undefined || isValidating ? undefined : data,
    pending: target !== null && (isLoading || isValidating)
  };
}
