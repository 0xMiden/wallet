/**
 * The routes of the Deposit flow and their order: the relay routes (Agglayer, Epoch, Circle xReserve) and NEAR
 * Intents. The relay screen and the NEAR Intents flow use these to fill one list ("Choose a route").
 */
import BigNumber from 'bignumber.js';

import { usdcxArrivalKey } from 'lib/usdcx/constant';
import type { DepositRouteOption } from 'screens/deposit-flow/DepositRoutePicker';
import type { DepositAmountValue } from 'screens/deposit-flow/types';

import type { RelayRoute } from './relay-deposit-record';

/** The id of the NEAR Intents route in the list of routes (the mock-up's route `N`). */
export const NEAR_ROUTE_ID = 'near-intents';

/**
 * The relay routes by cost, the mock-up's order (`routeRowsV`, `cost = { A: 1, E: 2 }`): Agglayer takes no bridge fee,
 * so it receives most. Circle is not in the mock-up's sheet; its fee model has no bridge fee for Circle, so it comes
 * before Epoch.
 */
export const RELAY_ROUTES_BY_COST: readonly RelayRoute[] = ['agglayer', 'usdcx', 'epoch'];
/** The i18n key of a route's arrival time, in one wording for every route. Circle takes less time from Arc. */
export function arrivalKeyOf(route: RelayRoute, chainId: number): string {
  switch (route) {
    case 'agglayer':
      return 'depositFlowArrivesAgglayer';
    case 'epoch':
      return 'depositFlowArrivesEpoch';
    case 'usdcx':
      return usdcxArrivalKey(chainId) === 'usdcxArrivalArc'
        ? 'depositFlowArrivesCircleArc'
        : 'depositFlowArrivesCircle';
  }
}

/** The i18n key of a relay route's name. */
export function relayRouteNameKey(route: RelayRoute): string {
  switch (route) {
    case 'agglayer':
      return 'depositFlowRouteAgglayer';
    case 'epoch':
      return 'depositFlowRouteEpoch';
    case 'usdcx':
      return 'depositFlowRouteCircle';
  }
}

/** The relay route of a list id, or undefined for another id. */
export function relayRouteOfId(id: string): RelayRoute | undefined {
  return RELAY_ROUTES_BY_COST.find(route => route === id);
}

/** An amount in whole token units. */
function wholeUnits(value: DepositAmountValue): BigNumber {
  return value.decimals === undefined
    ? new BigNumber(value.amount)
    : new BigNumber(value.amount.toString()).shiftedBy(-value.decimals);
}

/**
 * The rows by what they receive, most first. A row with no known amount comes after the rows with one, and a tie keeps
 * the given order.
 */
export function rankRouteOptions(rows: readonly DepositRouteOption[]): DepositRouteOption[] {
  return rows
    .map((row, index) => ({ row, index, value: row.received === undefined ? undefined : wholeUnits(row.received) }))
    .sort((a, b) => {
      if (a.value !== undefined && b.value !== undefined && !a.value.eq(b.value)) return a.value.gt(b.value) ? -1 : 1;
      if ((a.value === undefined) !== (b.value === undefined)) return a.value === undefined ? 1 : -1;
      return a.index - b.index;
    })
    .map(({ row }) => row);
}

/**
 * What the amount step says when the chosen route cannot take the amount: to choose another route while one is left, else
 * to try another amount.
 */
export function routeUnavailableKey(routes: readonly DepositRouteOption[]): string {
  return routes.some(route => !route.selected && !route.unavailable)
    ? 'depositFlowRouteUnavailableChoose'
    : 'depositFlowRouteUnavailableAmount';
}

/**
 * The rows of the list: the relay rows as the relay screen orders them, and the routes of another flow (NEAR
 * Intents). With no other route the relay rows are returned as they are; else every row is ranked again.
 */
export function mergeRouteOptions(
  relayRows: readonly DepositRouteOption[],
  others: readonly DepositRouteOption[] | undefined
): readonly DepositRouteOption[] {
  if (others === undefined || others.length === 0) return relayRows;
  return rankRouteOptions([...relayRows, ...others]);
}
