import { useEffect, useMemo, useRef, useState } from 'react';

import { useDebounce } from 'use-debounce';

import { usePageActive } from 'app/layouts/page-active';
import { MIDEN_DESTINATION_CHAIN_ID } from 'lib/epoch';
import { previewRelaySendQuote } from 'lib/epoch/send-preview';
import type { RelaySource } from 'lib/evm-relay/source';
import type { RelayGasMode } from 'lib/evm-relay/types';
import type { AgglayerRecoveryConfig, EvmAddress } from 'lib/remote-config/schema';
import type { EpochDepositToken } from 'lib/remote-config/values';
import type { UsdcxSourceChain } from 'lib/usdcx/constant';

import { errorMessage } from './deposit-errors';
import { NATIVE_TOKEN_ADDRESS, pendingEstimateRoutesOf, toBaseUnits } from './deposit-screen-helpers';
import { isEpochQuoteRefused } from './relay-amounts';
import type { RelayRoute } from './relay-deposit-record';
import { relayEstimateCallsOf } from './relay-fee-estimate';
import { relayBridgeUnitsOrNull, relayReservesOf, type RelayReserves } from './relay-fee-reserve';
import { useCircleRelayEstimateCalls } from './useCircleRelayEstimateCalls';
import { useEpochLockConfig } from './useEpochLockConfig';
import { useRelayFeeReserve } from './useRelayFeeReserve';

export interface RelayRoutePreviewsInput {
  /** The amount step of a relay source is on screen. */
  active: boolean;
  /** The routes that the pair can take, and the chosen one. */
  routes: readonly RelayRoute[];
  selected: RelayRoute;
  gasMode: RelayGasMode;
  relaySource: RelaySource | undefined;
  chainId: number;
  tokenAddress: string | undefined;
  tokenDecimals: number;
  midenAccountId: string;
  /** The typed amount, decimal text. */
  amount: string;
  agglayer: AgglayerRecoveryConfig | undefined;
  usdcxSource: UsdcxSourceChain | undefined;
  executor: EvmAddress | undefined;
  allocatorUrl: string | undefined;
  /** The Epoch token of the pair, whether or not its route is chosen. */
  epochToken: EpochDepositToken | undefined;
}

/** What the routes that are not chosen would give for the typed amount. */
export interface RelayRoutePreviews {
  reserves: RelayReserves;
  reserveUnavailable: boolean;
  circleEstimate: bigint | undefined;
  epochReceive: { units: bigint; decimals: number } | null;
  epochFailed: boolean;
  epochRefused: boolean;
}

type EpochAnswer = { key: string } & ({ kind: 'quoted'; units: bigint } | { kind: 'failed'; refused: boolean });

/**
 * Prices the routes that are not chosen, so the list of routes can say what each one gives and which cannot take the
 * amount. Display only: a deposit is reviewed and signed with the fees and the quote of its own route (`useRelayFees`,
 * `useEpochDeposit`), so nothing here holds or blocks one. With one route it asks for nothing.
 */
export function useRelayRoutePreviews({
  active,
  routes,
  selected,
  gasMode,
  relaySource,
  chainId,
  tokenAddress,
  tokenDecimals,
  midenAccountId,
  amount,
  agglayer,
  usdcxSource,
  executor,
  allocatorUrl,
  epochToken
}: RelayRoutePreviewsInput): RelayRoutePreviews {
  const pageActive = usePageActive();
  const enabled = active && pageActive && routes.length > 1;
  const amountTyped = Number(amount) > 0;
  const estimating = enabled && amountTyped && gasMode === 'deduct';
  const others = routes.filter(route => route !== selected);
  const othersKey = others.join(',');

  const lock = useEpochLockConfig(allocatorUrl, chainId, estimating && others.includes('epoch'));
  const circle = useCircleRelayEstimateCalls(
    usdcxSource,
    executor,
    midenAccountId,
    estimating && others.includes('usdcx')
  );
  const estimateCalls = useMemo(
    () =>
      relayEstimateCallsOf({
        gasMode,
        routes: others,
        token: tokenAddress,
        midenAccountId,
        agglayer,
        usdcxSource,
        executorEstimateCalls: circle.calls,
        epochLock: lock.config
      }),
    // `othersKey` stands for `others`, which is a new array on each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agglayer, circle.calls, gasMode, lock.config, midenAccountId, othersKey, tokenAddress, usdcxSource]
  );
  const routeScopes = useMemo(() => {
    const relayExecutor = executor?.toLowerCase() ?? '';
    const usdcxRouteScope =
      usdcxSource == null
        ? ''
        : usdcxSource.route === 'xreserve'
          ? `xreserve:${usdcxSource.xReserve.toLowerCase()}`
          : `cctp-executor:${usdcxSource.tokenMessengerWithFees.toLowerCase()}:${usdcxSource.target.domain}:${usdcxSource.target.xReserve.toLowerCase()}`;
    return {
      usdcx: `${relayExecutor}:${midenAccountId}:${usdcxRouteScope}`,
      agglayer: agglayer == null ? '' : `${agglayer.contractAddress.toLowerCase()}:${agglayer.rollupId}`
    };
  }, [agglayer, executor, midenAccountId, usdcxSource]);
  const reserve = useRelayFeeReserve({
    gasMode,
    chainId,
    token: enabled ? tokenAddress : undefined,
    decimals: tokenDecimals,
    source: relaySource?.address,
    // `sponsor` mode has no fee to estimate, and the screen already checks its relayer.
    active: estimating,
    amountTyped,
    routeScopes,
    estimateCalls,
    pendingRoutes: pendingEstimateRoutesOf(circle.pending, lock.pendingRoutes).filter(route => others.includes(route))
  });
  const reserves = useMemo(() => relayReservesOf(reserve, tokenAddress, null), [reserve, tokenAddress]);

  const [settledAmount] = useDebounce(amount.trim(), 500);
  const sendUnits =
    epochToken === undefined
      ? null
      : relayBridgeUnitsOrNull(toBaseUnits(settledAmount, epochToken.decimals), reserves.epoch);
  const source = relaySource?.address;
  const key =
    enabled && source !== undefined && epochToken !== undefined && routes.includes('epoch') && (sendUnits ?? 0n) > 0n
      ? [
          allocatorUrl,
          source,
          midenAccountId,
          epochToken.chainId,
          epochToken.address,
          epochToken.midenFaucetId,
          sendUnits
        ].join(':')
      : null;
  const [answer, setAnswer] = useState<EpochAnswer | null>(null);
  const askedKey = useRef<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const ask = selected !== 'epoch';
  useEffect(() => {
    if (key === null || !ask || askedKey.current === key) return;
    if (source === undefined || epochToken === undefined || sendUnits === null) return;
    askedKey.current = key;
    const settle = (next: EpochAnswer) => {
      if (mounted.current && askedKey.current === next.key) setAnswer(next);
    };
    previewRelaySendQuote({
      sourceChainId: epochToken.chainId,
      destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
      evmSourceAddress: source,
      evmTokenAddress: epochToken.address,
      isNative: epochToken.address.toLowerCase() === NATIVE_TOKEN_ADDRESS,
      midenRecipientId: midenAccountId,
      midenFaucetId: epochToken.midenFaucetId,
      tokenInAmount: sendUnits.toString()
    }).then(
      units => settle({ key, kind: 'quoted', units }),
      (err: unknown) => {
        const refused = isEpochQuoteRefused(errorMessage(err));
        if (!refused) console.warn('[deposit] the Epoch route could not be priced for the list of routes', err);
        settle({ key, kind: 'failed', refused });
      }
    );
    // `key` holds every value of the request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask, key]);

  const current = answer !== null && answer.key === key && settledAmount === amount.trim() ? answer : null;
  return {
    reserves,
    reserveUnavailable: reserve.status === 'unavailable',
    circleEstimate: reserve.circleEstimate,
    epochReceive:
      current?.kind === 'quoted' && epochToken !== undefined
        ? { units: current.units, decimals: epochToken.midenDecimals }
        : null,
    epochFailed: current?.kind === 'failed',
    epochRefused: current?.kind === 'failed' && current.refused
  };
}
