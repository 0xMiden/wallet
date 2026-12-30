import type { DepositRouteOption } from 'screens/deposit-flow/DepositRoutePicker';

import {
  arrivalKeyOf,
  mergeRouteOptions,
  NEAR_ROUTE_ID,
  rankRouteOptions,
  relayRouteNameKey,
  relayRouteOfId,
  routeUnavailableKey
} from './deposit-routes';

const ARC = 5042002;

jest.mock('lib/usdcx/constant', () => ({
  usdcxArrivalKey: (chainId: number) => (chainId === 5042002 ? 'usdcxArrivalArc' : 'usdcxArrival')
}));

function row(id: string, overrides: Partial<DepositRouteOption> = {}): DepositRouteOption {
  return { id, name: id, arrivesIn: '', selected: false, ...overrides };
}

describe('deposit routes', () => {
  it('names the arrival time and the name of each relay route', () => {
    expect(arrivalKeyOf('agglayer', 1)).toBe('depositFlowArrivesAgglayer');
    expect(arrivalKeyOf('epoch', 1)).toBe('depositFlowArrivesEpoch');
    expect(arrivalKeyOf('usdcx', 1)).toBe('depositFlowArrivesCircle');
    expect(arrivalKeyOf('usdcx', ARC)).toBe('depositFlowArrivesCircleArc');
    expect(relayRouteNameKey('agglayer')).toBe('depositFlowRouteAgglayer');
    expect(relayRouteNameKey('epoch')).toBe('depositFlowRouteEpoch');
    expect(relayRouteNameKey('usdcx')).toBe('depositFlowRouteCircle');
  });

  it('reads a relay route from a list id, and nothing from another id', () => {
    expect(relayRouteOfId('epoch')).toBe('epoch');
    expect(relayRouteOfId(NEAR_ROUTE_ID)).toBeUndefined();
  });

  it('returns the relay rows as they are when no other route serves the pair', () => {
    const rows = [row('agglayer')];
    expect(mergeRouteOptions(rows, undefined)).toBe(rows);
    expect(mergeRouteOptions(rows, [])).toBe(rows);
  });

  it('puts NEAR Intents after the relay routes when it receives less, and keeps a tie in order', () => {
    const merged = mergeRouteOptions(
      [row('agglayer', { received: { amount: '10' } }), row('epoch', { received: { amount: '10' } })],
      [row(NEAR_ROUTE_ID, { received: { amount: 9_800_000n, decimals: 6 } })]
    );
    expect(merged.map(option => option.id)).toEqual(['agglayer', 'epoch', NEAR_ROUTE_ID]);
  });

  it('puts the route that receives most first, across token scales', () => {
    const merged = rankRouteOptions([
      row('agglayer', { received: { amount: '10' } }),
      row(NEAR_ROUTE_ID, { received: { amount: 10_500_000n, decimals: 6 } })
    ]);
    expect(merged.map(option => option.id)).toEqual([NEAR_ROUTE_ID, 'agglayer']);
  });

  it('keeps a route with no known amount after the routes with one, else the given order', () => {
    const merged = rankRouteOptions([row('other'), row('agglayer', { received: { amount: '1' } })]);
    expect(merged.map(option => option.id)).toEqual(['agglayer', 'other']);
    const unknown = rankRouteOptions([row('usdcx'), row('epoch'), row(NEAR_ROUTE_ID)]);
    expect(unknown.map(option => option.id)).toEqual(['usdcx', 'epoch', NEAR_ROUTE_ID]);
  });

  it('points to another route only while one can take the amount', () => {
    const refused = row('epoch', { selected: true, unavailable: true });
    expect(routeUnavailableKey([refused, row('usdcx')])).toBe('depositFlowRouteUnavailableChoose');
    expect(routeUnavailableKey([refused, row('usdcx', { unavailable: true })])).toBe(
      'depositFlowRouteUnavailableAmount'
    );
    expect(routeUnavailableKey([refused])).toBe('depositFlowRouteUnavailableAmount');
  });
});
