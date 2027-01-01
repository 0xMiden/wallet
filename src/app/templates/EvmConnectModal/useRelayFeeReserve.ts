import { useEffect, useRef, useState } from 'react';

import type { Address } from 'viem';

import type { BatchCall } from 'lib/evm-relay/batch';
import { fetchRelayAccount } from 'lib/evm-relay/client';
import { RelayApiError, RelayMismatchError, RelayRefusedError } from 'lib/evm-relay/errors';
import { readRelayFeeTokenPriceMicroUsd } from 'lib/evm-relay/fee-price';
import { assertRelayAccountMatches, type RelayFeeTokenValue, relayMaxFeeUnits } from 'lib/evm-relay/guards';
import { lowerAddress } from 'lib/evm-relay/parse';
import { estimateRelayFee, type RelayFeeAsset } from 'lib/evm-relay/quote';
import type { RelayGasMode } from 'lib/evm-relay/types';
import { getRelayChain } from 'lib/remote-config/values';
import type { BridgeDepositReserveCause } from 'lib/telemetry/ui-producer-diagnostics';

import type { RelayRoute } from './relay-deposit-record';
import type { RelayEstimateCalls } from './relay-fee-estimate';
import {
  type RelayBlockCause,
  type RelayEstimateState,
  type RelayFeeLimit,
  type RelayFeeReserve,
  type RelaySponsorCheck,
  relayFeeReserveOf,
  relaySponsorReserveOf
} from './relay-fee-reserve';

const LOADING: RelayFeeLimit = { status: 'loading', unitsPerRelay: 0n };
const ROUTES: readonly RelayRoute[] = ['agglayer', 'epoch', 'usdcx'];
const NO_SPONSOR_CAUSE: RelaySponsorCheck = { cause: undefined };

function unavailableLimit(reserveCause: BridgeDepositReserveCause): RelayFeeLimit {
  return { status: 'unavailable', unitsPerRelay: 0n, reserveCause };
}

/** The time before the hook reads the price again after a read that gave no fee limit. */
export const RELAY_FEE_RESERVE_RETRY_MS = 30_000;
/** The time after which the hook reads the relay account again in `sponsor` mode, while the step stays open. */
export const RELAY_FEE_ESTIMATE_REFRESH_MS = 60_000;

/**
 * The highest relay fee of ONE relay on `chainId`, in base units of `token`: the fee limit of the chain at the
 * wallet's own price of the token (`relayMaxFeeUnits`). `unavailable` when the config has no relay entry for the chain,
 * the wallet has no price of the token, the price read fails, or the limit buys less than one base unit.
 */
export async function readRelayFeeLimit(
  chainId: number,
  token: Address,
  decimals: number,
  priceOf?: (chainId: number, token: Address) => Promise<bigint | undefined>
): Promise<RelayFeeLimit> {
  try {
    const chain = getRelayChain(chainId);
    if (chain === null) return unavailableLimit('relay_chain_missing');
    let priceMicroUsd: bigint | undefined;
    if (priceOf === undefined) {
      const result = await readRelayFeeTokenPriceMicroUsd(chainId, token);
      if (!result.ok) return unavailableLimit(result.cause);
      priceMicroUsd = result.priceMicroUsd;
    } else {
      priceMicroUsd = await priceOf(chainId, token);
    }
    if (priceMicroUsd === undefined || priceMicroUsd <= 0n) return unavailableLimit('price_missing');
    const unitsPerRelay = relayMaxFeeUnits(chain, { decimals, priceMicroUsd });
    return unitsPerRelay > 0n ? { status: 'ready', unitsPerRelay } : unavailableLimit('limit_zero');
  } catch (err) {
    console.warn('[deposit] the relay fee limit cannot be read', err);
    return unavailableLimit('limit_threw');
  }
}

/**
 * The answer of one estimate: the fee, a failure (the route keeps the fee limit), no price of the token, or a cause
 * that blocks the deposit.
 */
export type RelayEstimateResult =
  | { kind: 'fee'; fee: bigint; tokenValue?: RelayFeeTokenValue }
  | Extract<RelayEstimateState, { kind: 'failed' | 'no-price' | 'blocked' }>;

/**
 * Why a failed estimate blocks the deposit, or undefined for a failure that does not. The submit would fail for the
 * same cause after the funds are at the deposit address, so the amount step must refuse the deposit first.
 */
export function relayBlockCauseOfError(err: unknown): RelayBlockCause | undefined {
  if (err instanceof RelayMismatchError) return 'config-mismatch';
  if (err instanceof RelayApiError && err.code === 'relayer_unfunded') return 'relayer-unfunded';
  return undefined;
}

/**
 * The relay estimate of the calls of one route (`estimateRelayFee`). A failure with a block cause
 * (`relayBlockCauseOfError`) is `blocked`. Every other failure but `fee-price-unavailable` is `failed`, with one
 * warning: the route then keeps the fee limit, and the screen shows no error for it.
 */
export async function readRelayFeeEstimate(
  source: Address,
  chainId: number,
  calls: readonly BatchCall[],
  feeToken: RelayFeeAsset,
  estimate: typeof estimateRelayFee = estimateRelayFee
): Promise<RelayEstimateResult> {
  try {
    const checked = await estimate(source, chainId, calls, feeToken);
    return {
      kind: 'fee',
      fee: checked.fee,
      ...(checked.tokenValue === undefined ? {} : { tokenValue: checked.tokenValue })
    };
  } catch (err) {
    if (err instanceof RelayRefusedError && err.reason === 'fee-price-unavailable') return { kind: 'no-price' };
    const cause = relayBlockCauseOfError(err);
    if (cause !== undefined) {
      console.warn('[deposit] the relay fee estimate shows that the relay cannot run a deposit now', err);
      return { kind: 'blocked', cause };
    }
    console.warn('[deposit] the relay fee estimate failed, so the review keeps the fee limit', err);
    return { kind: 'failed' };
  }
}

/**
 * The `sponsor` mode check of the relayer, before the user sends funds: the account of the relay address
 * (`GET /v1/account`, with no token, so it reads no balance of the address). `sponsor` mode has no estimate and no
 * quote, so this read is the one that says that the relayer cannot pay the gas (`relayerFunded: false`) or that the
 * service does not match the wallet config. Null for any other failure, with one warning: the read says nothing
 * then, and the address step reports its own failures.
 */
export async function readRelaySponsorCheck(
  source: Address,
  chainId: number,
  fetchAccount: typeof fetchRelayAccount = fetchRelayAccount
): Promise<RelaySponsorCheck | null> {
  try {
    const chain = getRelayChain(chainId);
    if (chain === null) return NO_SPONSOR_CAUSE;
    const account = await fetchAccount({ chainId, address: source });
    assertRelayAccountMatches(account, chain, source);
    if (account.relayerFunded !== false) return NO_SPONSOR_CAUSE;
    console.warn('[deposit] the relay account shows that the relayer cannot pay the gas of a deposit now');
    return { cause: 'relayer-unfunded' };
  } catch (err) {
    const cause = relayBlockCauseOfError(err);
    if (cause === undefined) {
      console.warn('[deposit] the relay account read failed, so it does not say if the relayer can pay', err);
      return null;
    }
    console.warn('[deposit] the relay account shows that the relay cannot run a deposit now', err);
    return { cause };
  }
}

export interface RelayFeeReserveInput {
  gasMode: RelayGasMode;
  chainId: number;
  /** The source token. The zero address is the native coin. */
  token: string | undefined;
  decimals: number;
  /** The relay address: the source of the estimate. */
  source: string | undefined;
  /** The amount or the review step is on screen, and the page is active: only then the hook asks the relay. */
  active: boolean;
  /**
   * The user typed an amount above zero. The hook asks for no estimate before that: an estimate with no amount on
   * screen is a request for nothing.
   */
  amountTyped: boolean;
  /** Advancing this counter clears prior route estimates (e.g. when starting a new deposit). */
  resetKey?: number;
  /** Currently selected relay route (`estimateRoute`), used to hold blocked state while rebuilding calls. */
  selectedRoute?: RelayRoute;
  /** Extra per-route scope suffixes included in `routeKey` (e.g. executor and Miden account for `usdcx`). */
  routeScopes?: Partial<Record<RelayRoute, string>>;
  /** Called when a blocked or unpriced route schedules a retry after backoff. */
  onRetry?: (route: RelayRoute) => void;
  /** The estimate calls of each route that has an estimate (`relayEstimateCallsOf`). */
  estimateCalls: RelayEstimateCalls;
  /**
   * The routes whose estimate calls are not known yet (the Epoch route while its lock settings load). Such a route has
   * no reserve (null), as while its first estimate is in flight.
   */
  pendingRoutes?: readonly RelayRoute[];
}

function callsSignature(calls: readonly BatchCall[]): string {
  return calls.map(call => `${call.to.toLowerCase()}:${call.value.toString()}:${call.data.toLowerCase()}`).join('|');
}

interface WantedEstimate {
  route: RelayRoute;
  /** The key of the route for one reset epoch, source, chain, token and decimals. */
  routeKey: string;
  calls: readonly BatchCall[];
  callsSig: string;
}

/**
 * The relay fee reserve of ONE relay of each route of the source token (`relay-fee-reserve.ts`): `off` in `sponsor`
 * mode, else the fee limit of the chain, lowered to the estimate of the route times the margin when the relay gives
 * one. The caller multiplies it by the number of relays of each route (`relayReservesOf`).
 *
 * - In `sponsor` mode the hook asks the relay account of the source on the chain (`readRelaySponsorCheck`) while
 *   `active`: at once, and again every `RELAY_FEE_ESTIMATE_REFRESH_MS`. Until the first answer of a chain and source
 *   the reserve is `off` with `checking`; an answer with a cause makes it `unavailable` with that cause
 *   (`relaySponsorReserveOf`).
 * - The fee limit is read once for each chain, token and decimals, and again every `RELAY_FEE_RESERVE_RETRY_MS` after
 *   an `unavailable` read.
 * - The estimate of a route is asked ONE time for each chain, token and route, only while `active` and after the user
 *   typed an amount (`amountTyped`). The estimate calls carry a tiny amount and do not change with the typed amount,
 *   so one answer serves the route while the screen stays mounted: there is no refresh, and calls that change later
 *   (Circle signs its sample quote again) start no new request. The margin over the estimate and the exact fees at
 *   the arrival of the funds cover a gas price that moves. Until the estimate of a route answers, that route has no
 *   reserve (null). The same applies to a route of `pendingRoutes`, whose calls are not known yet.
 */
export function useRelayFeeReserve(input: RelayFeeReserveInput): RelayFeeReserve {
  const {
    gasMode,
    chainId,
    decimals,
    active,
    amountTyped,
    resetKey = 0,
    selectedRoute,
    routeScopes,
    onRetry,
    estimateCalls,
    pendingRoutes = []
  } = input;
  const address = gasMode === 'deduct' ? lowerAddress(input.token) : null;
  const source = lowerAddress(input.source);
  const limitKey = address === null ? null : `${chainId}:${address}:${decimals}`;
  const limitKeyRef = useRef(limitKey);
  const limitGenRef = useRef(0);
  const limitReqSeqRef = useRef(0);
  const lastLimitSeqRef = useRef(0);
  const readyLimitGenRef = useRef(-1);
  if (limitKeyRef.current !== limitKey) {
    limitKeyRef.current = limitKey;
    limitGenRef.current += 1;
    lastLimitSeqRef.current = 0;
    readyLimitGenRef.current = -1;
  }
  const [read, setRead] = useState<{ key: string; limit: RelayFeeLimit } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [estimates, setEstimates] = useState<Readonly<Record<string, RelayEstimateResult>>>({});
  // The last `sponsor` mode check of each chain and source.
  const [sponsorChecks, setSponsorChecks] = useState<Readonly<Record<string, RelaySponsorCheck>>>({});
  const inFlightRef = useRef(new Set<string>());
  const settledRef = useRef(new Map<string, { kind: RelayEstimateResult['kind']; callsSig: string }>());
  const retryTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const mountedRef = useRef(true);
  const canRetryRef = useRef(active && amountTyped);
  canRetryRef.current = active && amountTyped;
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;
  const [estimateTick, setEstimateTick] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    const timers = retryTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (limitKey === null || address === null) return undefined;
    const gen = limitGenRef.current;
    const seq = ++limitReqSeqRef.current;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    readRelayFeeLimit(chainId, address, decimals).then(limit => {
      if (cancelled || gen !== limitGenRef.current) return;
      if (seq >= lastLimitSeqRef.current && !(limit.status !== 'ready' && readyLimitGenRef.current === gen)) {
        if (limit.status === 'ready') {
          lastLimitSeqRef.current = seq;
          readyLimitGenRef.current = gen;
        }
        setRead({ key: limitKey, limit });
      }
      if (limit.status === 'unavailable' && readyLimitGenRef.current !== gen) {
        retry = setTimeout(() => {
          if (readyLimitGenRef.current === gen) return;
          setAttempt(count => count + 1);
        }, RELAY_FEE_RESERVE_RETRY_MS);
      }
    });
    return () => {
      cancelled = true;
      if (retry !== undefined) clearTimeout(retry);
    };
  }, [address, attempt, chainId, decimals, limitKey]);

  const routeKeyOf = (route: RelayRoute): string => {
    const extraScope = routeScopes?.[route];
    return extraScope !== undefined && extraScope !== ''
      ? `${resetKey}:${source}:${limitKey}:${route}:${extraScope}`
      : `${resetKey}:${source}:${limitKey}:${route}`;
  };

  const wanted: WantedEstimate[] = [];
  if (limitKey !== null && source !== null) {
    for (const route of ROUTES) {
      const calls = estimateCalls[route];
      if (calls !== undefined) {
        wanted.push({
          route,
          routeKey: routeKeyOf(route),
          calls,
          callsSig: callsSignature(calls)
        });
      }
    }
  }
  const wantedCallsKey = wanted.map(entry => `${entry.routeKey}=${entry.callsSig}`).join('|');
  const wantedRef = useRef(wanted);
  wantedRef.current = wanted;

  useEffect(() => {
    const cancelRetryTimers = (onlyUnwanted: boolean) => {
      const activeKeys = onlyUnwanted ? new Set(wantedRef.current.map(entry => entry.routeKey)) : null;
      for (const [key, timer] of retryTimersRef.current) {
        if (activeKeys !== null && activeKeys.has(key)) continue;
        clearTimeout(timer);
        retryTimersRef.current.delete(key);
        const settled = settledRef.current.get(key);
        if (settled !== undefined && (settled.kind === 'blocked' || settled.kind === 'no-price')) {
          settledRef.current.delete(key);
        }
      }
    };
    if (!active || !amountTyped || wantedCallsKey === '' || address === null || source === null) {
      cancelRetryTimers(false);
      return undefined;
    }
    const feeToken: RelayFeeAsset = { address, decimals };
    const estimateLimitKey = limitKey;
    const estimateGen = limitGenRef.current;
    for (const { route, routeKey, calls, callsSig } of wantedRef.current) {
      if (inFlightRef.current.has(routeKey)) continue;
      const settled = settledRef.current.get(routeKey);
      if (settled !== undefined && (settled.kind !== 'failed' || settled.callsSig === callsSig)) continue;
      const estimateSeq = ++limitReqSeqRef.current;
      inFlightRef.current.add(routeKey);
      readRelayFeeEstimate(source, chainId, calls, feeToken).then(result => {
        inFlightRef.current.delete(routeKey);
        if (!mountedRef.current) return;
        const clearRetryTimer = () => {
          const existingTimer = retryTimersRef.current.get(routeKey);
          if (existingTimer !== undefined) {
            clearTimeout(existingTimer);
            retryTimersRef.current.delete(routeKey);
          }
        };
        if (result.kind === 'fee') {
          if (
            result.tokenValue !== undefined &&
            result.tokenValue.priceMicroUsd > 0n &&
            estimateLimitKey !== null &&
            estimateGen === limitGenRef.current &&
            estimateSeq >= lastLimitSeqRef.current
          ) {
            const chain = getRelayChain(chainId);
            const nextUnits = chain === null ? 0n : relayMaxFeeUnits(chain, result.tokenValue);
            if (nextUnits > 0n) {
              lastLimitSeqRef.current = estimateSeq;
              readyLimitGenRef.current = estimateGen;
              setRead({ key: estimateLimitKey, limit: { status: 'ready', unitsPerRelay: nextUnits } });
            }
          }
          setEstimates(current => ({ ...current, [routeKey]: result }));
          clearRetryTimer();
          settledRef.current.set(routeKey, { kind: result.kind, callsSig });
          return;
        }
        const currentWanted = wantedRef.current.find(entry => entry.routeKey === routeKey);
        if (canRetryRef.current && currentWanted !== undefined && currentWanted.callsSig !== callsSig) {
          clearRetryTimer();
          settledRef.current.delete(routeKey);
          setEstimateTick(tick => tick + 1);
          return;
        }
        if (result.kind === 'failed') {
          setEstimates(current => ({ ...current, [routeKey]: result }));
          clearRetryTimer();
          settledRef.current.set(routeKey, { kind: result.kind, callsSig });
          return;
        }
        const stillWanted = canRetryRef.current && currentWanted !== undefined;
        if (!stillWanted) {
          settledRef.current.delete(routeKey);
          return;
        }
        setEstimates(current => ({ ...current, [routeKey]: result }));
        settledRef.current.set(routeKey, { kind: result.kind, callsSig });
        if (!retryTimersRef.current.has(routeKey)) {
          const delayMs = result.kind === 'blocked' ? RELAY_FEE_ESTIMATE_REFRESH_MS : RELAY_FEE_RESERVE_RETRY_MS;
          const timer = setTimeout(() => {
            retryTimersRef.current.delete(routeKey);
            settledRef.current.delete(routeKey);
            if (!mountedRef.current) return;
            onRetryRef.current?.(route);
            setEstimateTick(tick => tick + 1);
          }, delayMs);
          retryTimersRef.current.set(routeKey, timer);
        }
      });
    }
    return () => {
      cancelRetryTimers(canRetryRef.current);
    };
  }, [active, address, amountTyped, chainId, decimals, estimateTick, limitKey, source, wantedCallsKey]);

  const sponsorKey = gasMode === 'sponsor' && source !== null ? `${chainId}:${source}` : null;
  useEffect(() => {
    if (!active || sponsorKey === null || source === null) return undefined;
    let stopped = false;
    const check = () => {
      readRelaySponsorCheck(source, chainId).then(answer => {
        if (stopped) return;
        setSponsorChecks(current => {
          const last = current[sponsorKey];
          // A read that failed says nothing: it keeps the last answer, and with no answer yet it ends the wait.
          const next = answer ?? last ?? NO_SPONSOR_CAUSE;
          return next === last ? current : { ...current, [sponsorKey]: next };
        });
      });
    };
    check();
    const timer = setInterval(check, RELAY_FEE_ESTIMATE_REFRESH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [active, chainId, source, sponsorKey]);

  const limit = read !== null && read.key === limitKey ? read.limit : LOADING;
  const stateOf = (route: RelayRoute): RelayEstimateState => {
    const entry = wanted.find(candidate => candidate.route === route);
    // Keep the resolved estimate for this reset epoch, source, chain, token, and decimals across route switches.
    if (entry !== undefined) return estimates[entry.routeKey] ?? { kind: 'pending' };
    if (amountTyped && limitKey !== null && source !== null) {
      const cached = estimates[routeKeyOf(route)];
      if (cached?.kind === 'fee') return cached;
      if (
        (route === selectedRoute || pendingRoutes.includes(route)) &&
        (cached?.kind === 'blocked' || cached?.kind === 'no-price')
      ) {
        return cached;
      }
    }
    return pendingRoutes.includes(route) ? { kind: 'pending' } : { kind: 'none' };
  };
  const circle = stateOf('usdcx');
  const agglayer = stateOf('agglayer');
  const sponsorCheck = sponsorKey === null ? undefined : sponsorChecks[sponsorKey];
  const reserve =
    gasMode === 'deduct'
      ? relayFeeReserveOf(limit, { agglayer, epoch: stateOf('epoch'), usdcx: circle })
      : relaySponsorReserveOf(sponsorCheck, active && sponsorKey !== null);
  const next: RelayFeeReserve =
    reserve.status === 'ready'
      ? {
          ...reserve,
          ...(circle.kind === 'fee' && { circleEstimate: circle.fee }),
          ...(agglayer.kind === 'fee' && { agglayerEstimate: agglayer.fee })
        }
      : reserve;
  // The same values give the same object, so the callers' memos and callbacks do not change on each render.
  const last = useRef<RelayFeeReserve>(next);
  if (!sameReserve(last.current, next)) last.current = next;
  return last.current;
}

function sameReserve(left: RelayFeeReserve, right: RelayFeeReserve): boolean {
  return (
    left.status === right.status &&
    left.blocked === right.blocked &&
    left.reserveCause === right.reserveCause &&
    left.checking === right.checking &&
    left.circleEstimate === right.circleEstimate &&
    left.agglayerEstimate === right.agglayerEstimate &&
    ROUTES.every(route => left.perRelay[route] === right.perRelay[route])
  );
}
