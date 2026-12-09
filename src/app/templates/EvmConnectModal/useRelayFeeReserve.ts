import { useEffect, useRef, useState } from 'react';

import type { Address } from 'viem';

import type { BatchCall } from 'lib/evm-relay/batch';
import { fetchRelayAccount } from 'lib/evm-relay/client';
import { RelayApiError, RelayMismatchError, RelayRefusedError } from 'lib/evm-relay/errors';
import { relayFeeTokenPriceMicroUsd } from 'lib/evm-relay/fee-price';
import { assertRelayAccountMatches, relayMaxFeeUnits } from 'lib/evm-relay/guards';
import { lowerAddress } from 'lib/evm-relay/parse';
import { estimateRelayFee, type RelayFeeAsset } from 'lib/evm-relay/quote';
import type { RelayGasMode } from 'lib/evm-relay/types';
import { getRelayChain } from 'lib/remote-config/values';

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
const UNAVAILABLE: RelayFeeLimit = { status: 'unavailable', unitsPerRelay: 0n };
const ROUTES: readonly RelayRoute[] = ['agglayer', 'epoch', 'usdcx'];
const NO_SPONSOR_CAUSE: RelaySponsorCheck = { cause: undefined };

/** The time before the hook reads the price again after a read that gave no fee limit. */
export const RELAY_FEE_RESERVE_RETRY_MS = 30_000;
/** The time after which the hook asks for the estimate of a route again, while the step stays open. */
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
  priceOf: (chainId: number, token: Address) => Promise<bigint | undefined> = relayFeeTokenPriceMicroUsd
): Promise<RelayFeeLimit> {
  try {
    const chain = getRelayChain(chainId);
    if (chain === null) return UNAVAILABLE;
    const priceMicroUsd = await priceOf(chainId, token);
    if (priceMicroUsd === undefined || priceMicroUsd <= 0n) return UNAVAILABLE;
    const unitsPerRelay = relayMaxFeeUnits(chain, { decimals, priceMicroUsd });
    return unitsPerRelay > 0n ? { status: 'ready', unitsPerRelay } : UNAVAILABLE;
  } catch (err) {
    console.warn('[deposit] the relay fee limit cannot be read', err);
    return UNAVAILABLE;
  }
}

/**
 * The answer of one estimate: the fee, a failure (the route keeps the fee limit), no price of the token, or a cause
 * that blocks the deposit.
 */
export type RelayEstimateResult = Extract<RelayEstimateState, { kind: 'fee' | 'failed' | 'no-price' | 'blocked' }>;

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
    return { kind: 'fee', fee: checked.fee };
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
  /** The amount or the review step is on screen, and the page is active: only then the hook asks for estimates. */
  active: boolean;
  /** The estimate calls of each route that has an estimate (`relayEstimateCallsOf`). */
  estimateCalls: RelayEstimateCalls;
  /**
   * The routes whose estimate calls are not known yet (the Epoch route while its lock settings load). Such a route has
   * no reserve (null), as while its first estimate is in flight.
   */
  pendingRoutes?: readonly RelayRoute[];
}

/** A key of the calls: the same calls give the same key, whatever object holds them. */
function callsKey(calls: readonly BatchCall[]): string {
  return calls.map(call => `${call.to}:${call.value}:${call.data}`).join(',');
}

interface WantedEstimate {
  route: RelayRoute;
  /** The key of the route for one chain, token and decimals. The last estimate of the route is kept under it. */
  routeKey: string;
  /** The key of the calls of the route: one request for each. */
  key: string;
  calls: readonly BatchCall[];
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
 * - The estimate of a route is asked once for each chain, token and calls (the calls do not change with the typed
 *   amount), only while `active`, and again every `RELAY_FEE_ESTIMATE_REFRESH_MS` while it stays active. One request
 *   of a route runs at a time. While the first estimate of a route is in flight, that route has no reserve (null).
 *   When its calls change, it keeps its last estimate for the same chain, token and decimals until the new estimate
 *   answers. The same applies to a route of `pendingRoutes`, whose calls are not known yet.
 */
export function useRelayFeeReserve(input: RelayFeeReserveInput): RelayFeeReserve {
  const { gasMode, chainId, decimals, active, estimateCalls, pendingRoutes = [] } = input;
  const address = gasMode === 'deduct' ? lowerAddress(input.token) : null;
  const source = lowerAddress(input.source);
  const limitKey = address === null ? null : `${chainId}:${address}:${decimals}`;
  const [read, setRead] = useState<{ key: string; limit: RelayFeeLimit } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [estimates, setEstimates] = useState<Readonly<Record<string, RelayEstimateResult>>>({});
  // The last `sponsor` mode check of each chain and source.
  const [sponsorChecks, setSponsorChecks] = useState<Readonly<Record<string, RelaySponsorCheck>>>({});
  const askedAt = useRef(new Map<string, number>());
  const inFlight = useRef(new Set<string>());

  useEffect(() => {
    if (limitKey === null || address === null) return undefined;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    readRelayFeeLimit(chainId, address, decimals).then(limit => {
      if (cancelled) return;
      setRead({ key: limitKey, limit });
      if (limit.status === 'unavailable') {
        retry = setTimeout(() => setAttempt(count => count + 1), RELAY_FEE_RESERVE_RETRY_MS);
      }
    });
    return () => {
      cancelled = true;
      if (retry !== undefined) clearTimeout(retry);
    };
  }, [address, attempt, chainId, decimals, limitKey]);

  const wanted: WantedEstimate[] = [];
  if (limitKey !== null) {
    for (const route of ROUTES) {
      const calls = estimateCalls[route];
      if (calls !== undefined) {
        const routeKey = `${limitKey}:${route}`;
        wanted.push({ route, routeKey, key: `${routeKey}:${callsKey(calls)}`, calls });
      }
    }
  }
  const wantedKey = wanted.map(entry => entry.key).join('|');
  const wantedRef = useRef(wanted);
  wantedRef.current = wanted;

  useEffect(() => {
    if (!active || wantedKey === '' || address === null || source === null) return undefined;
    const feeToken: RelayFeeAsset = { address, decimals };
    const ask = (refresh: boolean) => {
      const now = Date.now();
      // The calls of a route can change (Circle signs the sample quote of its estimate again). Calls that are no
      // longer wanted are forgotten.
      const wantedKeys = new Set(wantedRef.current.map(entry => entry.key));
      for (const key of [...askedAt.current.keys()]) {
        if (!wantedKeys.has(key)) askedAt.current.delete(key);
      }
      for (const { routeKey, key, calls } of wantedRef.current) {
        const last = askedAt.current.get(key);
        if (inFlight.current.has(key)) continue;
        if (!refresh && last !== undefined && now - last < RELAY_FEE_ESTIMATE_REFRESH_MS) continue;
        inFlight.current.add(key);
        askedAt.current.set(key, now);
        readRelayFeeEstimate(source, chainId, calls, feeToken).then(result => {
          inFlight.current.delete(key);
          // An answer for calls that the route no longer wants is dropped: the estimate of its new calls is asked.
          if (!wantedRef.current.some(entry => entry.key === key)) return;
          setEstimates(current => ({ ...current, [routeKey]: result }));
        });
      }
    };
    ask(false);
    const timer = setInterval(() => ask(true), RELAY_FEE_ESTIMATE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [active, address, chainId, decimals, source, wantedKey]);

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
    // The last estimate of the route for this chain, token and decimals, whatever calls it was for.
    if (entry !== undefined) return estimates[entry.routeKey] ?? { kind: 'pending' };
    return pendingRoutes.includes(route) ? { kind: 'pending' } : { kind: 'none' };
  };
  const circle = stateOf('usdcx');
  const sponsorCheck = sponsorKey === null ? undefined : sponsorChecks[sponsorKey];
  const reserve =
    gasMode === 'deduct'
      ? relayFeeReserveOf(limit, { agglayer: stateOf('agglayer'), epoch: stateOf('epoch'), usdcx: circle })
      : relaySponsorReserveOf(sponsorCheck, active && sponsorKey !== null);
  const next =
    reserve.status === 'ready' && circle.kind === 'fee' ? { ...reserve, circleEstimate: circle.fee } : reserve;
  // The same values give the same object, so the callers' memos and callbacks do not change on each render.
  const last = useRef<RelayFeeReserve>(next);
  if (!sameReserve(last.current, next)) last.current = next;
  return last.current;
}

function sameReserve(left: RelayFeeReserve, right: RelayFeeReserve): boolean {
  return (
    left.status === right.status &&
    left.blocked === right.blocked &&
    left.checking === right.checking &&
    left.circleEstimate === right.circleEstimate &&
    ROUTES.every(route => left.perRelay[route] === right.perRelay[route])
  );
}
