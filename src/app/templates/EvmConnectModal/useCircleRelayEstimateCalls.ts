import { useEffect, useRef, useState } from 'react';

import type { BatchCall } from 'lib/evm-relay/batch';
import type { EvmAddress } from 'lib/remote-config/schema';
import type { UsdcxSourceChain } from 'lib/usdcx/constant';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import { buildDepositForBurnWithHookAndFeesArgs, buildExecutorBurnIntent, quoteExecutorBurn } from 'lib/usdcx/executor';

import { executorDepositCalls } from './relay-fee-estimate';

const SAMPLE_BURN_AMOUNT = '0.001';

/** Time before retrying a Circle sample quote failure when refreshing a blocked or unpriced estimate. */
export const CIRCLE_ESTIMATE_QUOTE_RETRY_MS = 30_000;

interface CircleCallsRead {
  key: string;
  calls: readonly BatchCall[] | undefined;
}

/**
 * Get Circle's signed fee for the sample that the relay simulates with its own USDC.
 *
 * Keeps component-local state so disabling, switching routes, or remounting never leaks stale cached quotes
 * before revalidation starts.
 */
export function useCircleRelayEstimateCalls(
  source: UsdcxSourceChain | undefined,
  executor: EvmAddress | undefined,
  midenAccountId: string,
  enabled: boolean,
  resetKey = 0,
  refreshKey = 0,
  retryOnError = false
): { calls: readonly BatchCall[] | undefined; pending: boolean } {
  const target = enabled && source?.route === 'cctp-executor' && executor !== undefined ? { source, executor } : null;
  const key =
    target === null
      ? null
      : `${resetKey}:${refreshKey}:${target.source.chain.id}:${target.source.usdc.toLowerCase()}:${target.source.tokenMessengerWithFees.toLowerCase()}:${target.source.target.domain}:${target.source.target.xReserve.toLowerCase()}:${target.executor.toLowerCase()}:${midenAccountId}`;

  const [read, setRead] = useState<CircleCallsRead | null>(null);
  const [retryAttempt, setRetryAttempt] = useState(0);
  if (key === null && read !== null) setRead(null);

  const targetRef = useRef(target);
  targetRef.current = target;
  const midenAccountIdRef = useRef(midenAccountId);
  midenAccountIdRef.current = midenAccountId;
  const retryOnErrorRef = useRef(retryOnError || refreshKey > 0);
  retryOnErrorRef.current = retryOnError || refreshKey > 0;

  useEffect(() => {
    const currentTarget = targetRef.current;
    if (key === null || currentTarget === null) return undefined;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const { source: targetSource, executor: targetExecutor } = currentTarget;
    const recipient = usdcxRemoteRecipientFor(midenAccountIdRef.current);
    const intent = buildExecutorBurnIntent(SAMPLE_BURN_AMOUNT, targetSource, recipient, targetExecutor);
    quoteExecutorBurn(targetSource, intent).then(
      quote => {
        if (cancelled) return;
        const args = buildDepositForBurnWithHookAndFeesArgs(targetSource, intent, quote, targetExecutor);
        const calls = executorDepositCalls(targetSource, args, {
          spender: targetSource.tokenMessengerWithFees,
          value: intent.value + quote.feeTotalAmount
        });
        setRead({ key, calls });
      },
      (err: unknown) => {
        if (cancelled) return;
        console.warn('[deposit] Circle relay sample quote failed', err);
        if (retryOnErrorRef.current) {
          retry = setTimeout(() => setRetryAttempt(count => count + 1), CIRCLE_ESTIMATE_QUOTE_RETRY_MS);
          return;
        }
        setRead({ key, calls: undefined });
      }
    );
    return () => {
      cancelled = true;
      if (retry !== undefined) clearTimeout(retry);
    };
  }, [key, retryAttempt]);

  if (key === null) return { calls: undefined, pending: false };
  if (read === null || read.key !== key) return { calls: undefined, pending: true };
  return { calls: read.calls, pending: false };
}
