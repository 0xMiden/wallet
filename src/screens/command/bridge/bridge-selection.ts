import BigNumber from 'bignumber.js';

import { assetKey, sameAsset, type BridgeAsset } from 'lib/bridge/core/assets';
import type { BridgeProvider } from 'lib/bridge/core/models';
import { bridgeFeeCharging } from 'lib/bridge/core/provider';
import { quoteAmounts, type TransferQuote } from 'lib/bridge/core/quote';
import type { BridgeRoute } from 'lib/bridge/core/routes';

export type BridgeSide = 'source' | 'destination';
export interface TokenChoice {
  asset: BridgeAsset;
  route: BridgeRoute;
}

// The wallet cannot quote an Epoch receive.
const isEpochReceive = (route: BridgeRoute) => route.provider === 'epoch' && route.mode === 'receive';
const otherSide = (side: BridgeSide): BridgeSide => (side === 'source' ? 'destination' : 'source');

export function defaultBridgeRoute(routes: readonly BridgeRoute[]): BridgeRoute | undefined {
  return routes.find(route => !isEpochReceive(route)) ?? routes[0];
}

function preferredRoute(routes: readonly BridgeRoute[], current: BridgeRoute): BridgeRoute | undefined {
  return (
    routes.find(route => route.provider === current.provider && !isEpochReceive(route)) ?? defaultBridgeRoute(routes)
  );
}

export function externalSide(route: BridgeRoute): BridgeSide {
  return route.mode === 'receive' ? 'source' : 'destination';
}

export function networkChoices(routes: readonly BridgeRoute[]): string[] {
  return [...new Set(routes.map(route => route[externalSide(route)].network))];
}

export function routeForNetwork(
  routes: readonly BridgeRoute[],
  current: BridgeRoute,
  network: string
): BridgeRoute | undefined {
  const external = externalSide(current);
  if (network === current[external].network) return current;
  const miden = otherSide(external);
  const onNetwork = routes.filter(route => route[external].network === network);
  return (
    preferredRoute(
      onNetwork.filter(route => sameAsset(route[miden], current[miden])),
      current
    ) ??
    preferredRoute(
      onNetwork.filter(route => route[external].symbol === current[external].symbol),
      current
    ) ??
    defaultBridgeRoute(onNetwork)
  );
}

export function tokenChoices(routes: readonly BridgeRoute[], current: BridgeRoute, side: BridgeSide): TokenChoice[] {
  const external = externalSide(current);
  const byAsset = new Map<string, BridgeRoute[]>();
  for (const route of routes) {
    if (route[external].network !== current[external].network) continue;
    const key = assetKey(route[side]);
    byAsset.set(key, [...(byAsset.get(key) ?? []), route]);
  }
  const other = otherSide(side);
  return [...byAsset.values()].map(group => {
    // By id: route objects are derived afresh on every render.
    const route =
      group.find(item => item.id === current.id) ??
      preferredRoute(
        group.filter(item => sameAsset(item[other], current[other])),
        current
      ) ??
      preferredRoute(group, current)!;
    return { asset: route[side], route };
  });
}

export function pairRoutes(routes: readonly BridgeRoute[], current: BridgeRoute): BridgeRoute[] {
  return routes.filter(
    route => sameAsset(route.source, current.source) && sameAsset(route.destination, current.destination)
  );
}

/**
 * Typical minutes from submit to funds arriving, measured on the mainnet nightly AggLayer loop (four runs on
 * 2026-11-29: the deposit landed 16 to 20 minutes after the run started and the exit was paid 13 to 20 minutes
 * after it). Epoch and Circle have no such measurement, so they show no time.
 */
const TYPICAL_MINUTES: Partial<Record<BridgeProvider, readonly [number, number]>> = { agglayer: [15, 20] };

export interface RouteCardFacts {
  typicalMinutes?: readonly [number, number];
  /** `none` when the provider takes no fee; else the live quote's fee in the source token. */
  fee?: 'none' | string;
}

/** What a route card can say about its route without inventing a number: unknown values are left out. */
export function routeCardFacts(
  route: BridgeRoute,
  selected: BridgeRoute | undefined,
  quote: TransferQuote | null | undefined
): RouteCardFacts {
  const minutes = TYPICAL_MINUTES[route.provider];
  const facts: RouteCardFacts = minutes ? { typicalMinutes: minutes } : {};
  const charging = bridgeFeeCharging(route);
  if (charging === 'none') return { ...facts, fee: 'none' };
  // Only the chosen route is quoted.
  if (!quote || route.id !== selected?.id || quote.request.routeId !== route.id) return facts;
  const { fee, sourceTotal, received } = quoteAmounts(route, quote);
  if (fee !== undefined) return { ...facts, fee };
  if (charging !== 'deducted' || route.source.symbol !== route.destination.symbol) return facts;
  const spread = new BigNumber(sourceTotal).minus(received);
  return spread.gte(0) ? { ...facts, fee: spread.toFixed() } : facts;
}

/** The sheet's fee row and each route card denominate and label a fee the same way. */
export function routeFeeDisplay(route: BridgeRoute): {
  labelKey: 'usdcxCircleFee' | 'commandBridgeFee';
  symbol: string;
} {
  return {
    labelKey: route.provider === 'xreserve' && route.mode === 'send' ? 'usdcxCircleFee' : 'commandBridgeFee',
    symbol: route.mode === 'send' ? route.destination.symbol : route.source.symbol
  };
}
