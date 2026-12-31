import { NO_FEE_YET } from './near-deposit';
import {
  amountValueText,
  amountValueUsd,
  epochReceiveOf,
  isEpochQuoteRefused,
  type RelayAmountsInput,
  relayReviewReceive,
  relayRouteRows,
  relayRouteView,
  unitsValue
} from './relay-amounts';
import type { RelayRoute } from './relay-deposit-record';

jest.mock('lib/usdcx/constant', () => ({
  usdcxArrivalKey: (chainId: number) => (chainId === 5042002 ? 'usdcxArrivalArc' : 'usdcxArrival')
}));

/** 1 POL typed, at 18 decimals. */
const ONE = 10n ** 18n;

const input = (overrides: Partial<RelayAmountsInput> = {}): RelayAmountsInput => ({
  typedUnits: ONE,
  typedText: '1',
  sourceDecimals: 18,
  circleExecutor: false,
  circleFee: undefined,
  circleQuoteFailed: false,
  epochQuoteFailed: false,
  epochReceive: null,
  loadingText: 'loading',
  relayReserve: { agglayer: 0n, epoch: 0n, usdcx: 0n },
  relayReserveUnavailable: false,
  ...overrides
});

/** `deduct` mode: the reserve of each route. The Epoch value here is twice the others, to tell the routes apart. */
const RESERVE = 10n ** 16n;
const deduct = (overrides: Partial<RelayAmountsInput> = {}): RelayAmountsInput =>
  input({ relayReserve: { agglayer: RESERVE, epoch: 2n * RESERVE, usdcx: RESERVE }, ...overrides });

describe('relayRouteView: the typed amount is what the user sends', () => {
  it('sends and receives the typed amount on Agglayer, with no fee', () => {
    expect(relayRouteView('agglayer', input())).toEqual({
      sendUnits: ONE,
      received: { amount: ONE, decimals: 18 },
      fee: { kind: 'none' },
      bridgeFee: { kind: 'none' },
      relayFee: undefined,
      feeShare: 0,
      noFit: false,
      waiting: false
    });
  });

  it('sends and receives the typed amount on a direct xReserve deposit (1:1)', () => {
    const view = relayRouteView('usdcx', input({ typedUnits: 1_500_000n, typedText: '1.5', sourceDecimals: 6 }));

    expect(view.sendUnits).toBe(1_500_000n);
    expect(view.received).toEqual({ amount: 1_500_000n, decimals: 6 });
    expect(view.fee).toEqual({ kind: 'none' });
  });

  it("takes Circle's executor fee out of the amount sent", () => {
    const view = relayRouteView(
      'usdcx',
      input({ typedUnits: 1_500_000n, typedText: '1.5', sourceDecimals: 6, circleExecutor: true, circleFee: 20_000n })
    );

    expect(view.sendUnits).toBe(1_500_000n);
    expect(view.received).toEqual({ amount: 1_480_000n, decimals: 6 });
    expect(view.fee).toEqual({ kind: 'amount', value: { amount: 20_000n, decimals: 6 } });
    expect(view.feeShare).toBeCloseTo(20_000 / 1_500_000);
  });

  it('waits for the Circle fee, and says so', () => {
    const view = relayRouteView('usdcx', input({ sourceDecimals: 6, typedUnits: 1_500_000n, circleExecutor: true }));

    expect(view.sendUnits).toBeNull();
    expect(view.received).toBeUndefined();
    expect(view.fee).toEqual({ kind: 'rate', text: 'loading' });
  });

  it('shows no fee and no wait when Circle refused the quote', () => {
    const view = relayRouteView(
      'usdcx',
      input({ sourceDecimals: 6, typedUnits: 1_500_000n, circleExecutor: true, circleQuoteFailed: true })
    );

    expect(view.fee).toEqual({ kind: 'rate', text: '–' });
  });

  it('has no fit when the Circle fee takes the whole amount', () => {
    const view = relayRouteView(
      'usdcx',
      input({ sourceDecimals: 6, typedUnits: 10_000n, typedText: '0.01', circleExecutor: true, circleFee: 20_000n })
    );

    expect(view).toMatchObject({ sendUnits: null, received: undefined, noFit: true, fee: { kind: 'rate', text: '–' } });
  });

  it('receives the Epoch quote result and takes the rest of the amount as the fee', () => {
    // 1 POL sent; 0.99949 POL arrives: the fee is 0.00051 POL.
    const receive = ONE - 510_000_000_000_000n;
    const view = relayRouteView('epoch', input({ epochReceive: { units: receive, decimals: 18 } }));

    expect(view.sendUnits).toBe(ONE);
    expect(view.received).toEqual({ amount: receive, decimals: 18 });
    expect(view.fee).toEqual({ kind: 'amount', value: { amount: 510_000_000_000_000n, decimals: 18 } });
  });

  it('takes the Epoch fee in the source token when the Miden token has fewer decimals', () => {
    // 1.505 USDC at 18 decimals; 1.5 arrives at 6 decimals.
    const view = relayRouteView(
      'epoch',
      input({
        typedUnits: 1_505_000_000_000_000_000n,
        typedText: '1.505',
        epochReceive: { units: 1_500_000n, decimals: 6 }
      })
    );

    expect(view.received).toEqual({ amount: 1_500_000n, decimals: 6 });
    expect(view.fee).toEqual({ kind: 'amount', value: { amount: 5_000_000_000_000_000n, decimals: 18 } });
  });

  it('waits for the Epoch quote, and has no "no fit" of its own', () => {
    expect(relayRouteView('epoch', input())).toMatchObject({
      sendUnits: null,
      noFit: false,
      fee: { kind: 'rate', text: 'loading' }
    });
  });

  it('shows no fee and no wait when the Epoch quote failed', () => {
    expect(relayRouteView('epoch', input({ epochQuoteFailed: true }))).toMatchObject({
      sendUnits: null,
      noFit: false,
      fee: { kind: 'rate', text: '–' }
    });
    // Only the Epoch route reads it.
    expect(relayRouteView('agglayer', input({ epochQuoteFailed: true })).fee).toEqual({ kind: 'none' });
  });

  it('has no numbers and no wait with no typed amount, and the rate of a 1:1 route', () => {
    expect(relayRouteView('agglayer', input({ typedUnits: null, typedText: '' }))).toEqual({
      sendUnits: null,
      received: undefined,
      fee: { kind: 'none' },
      bridgeFee: { kind: 'none' },
      relayFee: undefined,
      feeShare: undefined,
      noFit: false,
      waiting: false
    });
    expect(relayRouteView('usdcx', input({ typedUnits: null, typedText: '' })).fee).toEqual({ kind: 'none' });
    expect(relayRouteView('epoch', input({ typedUnits: null, typedText: '' })).fee).toEqual({
      kind: 'rate',
      text: '–'
    });
    expect(relayRouteView('usdcx', input({ typedUnits: null, typedText: '', circleExecutor: true })).fee).toEqual({
      kind: 'rate',
      text: '–'
    });
  });
});

describe('relayRouteView: the relay fee reserve of deduct mode', () => {
  it('bridges the typed amount less the reserve on Agglayer, and shows the reserve as the relay fee', () => {
    expect(relayRouteView('agglayer', deduct())).toEqual({
      sendUnits: ONE,
      received: { amount: ONE - RESERVE, decimals: 18 },
      fee: { kind: 'amount', value: { amount: RESERVE, decimals: 18 } },
      // Agglayer has no fee of its own: the one fee is the relay fee.
      bridgeFee: { kind: 'none' },
      relayFee: { kind: 'amount', value: { amount: RESERVE, decimals: 18 } },
      feeShare: Number(RESERVE) / Number(ONE),
      noFit: false,
      waiting: false
    });
  });

  it('gives the relay fee its own value while the numbers of the route are not known', () => {
    // No typed amount: the reserve is known, the fee of the Epoch route is not.
    const idle = relayRouteView('epoch', deduct({ typedUnits: null, typedText: '' }));
    expect(idle.relayFee).toEqual({ kind: 'amount', value: { amount: 2n * RESERVE, decimals: 18 } });
    expect(idle.bridgeFee).toEqual({ kind: 'rate', text: '–' });
    // The reserve is not known yet: the relay fee row waits, and a 1:1 route still has no fee of its own.
    const loading = relayRouteView('agglayer', input({ relayReserve: { agglayer: null, epoch: null, usdcx: null } }));
    expect(loading.relayFee).toEqual({ kind: 'rate', text: 'loading' });
    expect(loading.bridgeFee).toEqual({ kind: 'none' });
    // No price of the token: the relay fee has no value, and nothing waits for one.
    const unavailable = relayRouteView(
      'agglayer',
      input({ relayReserve: { agglayer: null, epoch: null, usdcx: null }, relayReserveUnavailable: true })
    );
    expect(unavailable.relayFee).toEqual({ kind: 'rate', text: '–' });
  });

  it('shows one fee on the executor route: the Circle fee plus the reserve', () => {
    const view = relayRouteView(
      'usdcx',
      deduct({
        typedUnits: 1_500_000n,
        typedText: '1.5',
        sourceDecimals: 6,
        circleExecutor: true,
        circleFee: 20_000n,
        relayReserve: { agglayer: 50_000n, epoch: 100_000n, usdcx: 50_000n }
      })
    );

    // The burn is 1.45 less the Circle fee: 1.43.
    expect(view.received).toEqual({ amount: 1_430_000n, decimals: 6 });
    expect(view.fee).toEqual({ kind: 'amount', value: { amount: 70_000n, decimals: 6 } });
    // The two rows: Circle's fee, and the relay fee reserve.
    expect(view.bridgeFee).toEqual({ kind: 'amount', value: { amount: 20_000n, decimals: 6 } });
    expect(view.relayFee).toEqual({ kind: 'amount', value: { amount: 50_000n, decimals: 6 } });
    expect(view.feeShare).toBeCloseTo(70_000 / 1_500_000);
  });

  it('shows the reserve as the fee of a direct xReserve deposit', () => {
    const view = relayRouteView(
      'usdcx',
      deduct({
        typedUnits: 1_500_000n,
        typedText: '1.5',
        sourceDecimals: 6,
        relayReserve: { agglayer: 50_000n, epoch: 100_000n, usdcx: 50_000n }
      })
    );

    expect(view.received).toEqual({ amount: 1_450_000n, decimals: 6 });
    expect(view.fee).toEqual({ kind: 'amount', value: { amount: 50_000n, decimals: 6 } });
  });

  it('takes the Epoch fee and the reserve as one fee: the typed amount less what arrives', () => {
    // The search ran for 1 POL less two reserves; 0.97 POL arrives.
    const receive = ONE - 3n * RESERVE;
    const view = relayRouteView('epoch', deduct({ epochReceive: { units: receive, decimals: 18 } }));

    expect(view.sendUnits).toBe(ONE);
    expect(view.fee).toEqual({ kind: 'amount', value: { amount: 3n * RESERVE, decimals: 18 } });
  });

  it('has no fit when the reserve takes all of the typed amount', () => {
    const view = relayRouteView('agglayer', deduct({ typedUnits: RESERVE, typedText: '0.01' }));

    expect(view).toMatchObject({ sendUnits: null, received: undefined, noFit: true, fee: { kind: 'rate', text: '–' } });
    expect(relayRouteView('epoch', deduct({ typedUnits: 2n * RESERVE })).noFit).toBe(true);
  });

  it('waits while the reserve is not known, and has no review', () => {
    const view = relayRouteView('agglayer', input({ relayReserve: { agglayer: null, epoch: null, usdcx: null } }));

    expect(view).toMatchObject({ sendUnits: null, noFit: false, fee: { kind: 'rate', text: 'loading' } });
  });

  it('does not wait when the reserve cannot be known', () => {
    const view = relayRouteView(
      'agglayer',
      input({ relayReserve: { agglayer: null, epoch: null, usdcx: null }, relayReserveUnavailable: true })
    );

    expect(view).toMatchObject({ sendUnits: null, noFit: false, fee: { kind: 'rate', text: '–' } });
  });

  it('shows no fee yet before an amount is typed when the reserve is pending', () => {
    const view = relayRouteView(
      'agglayer',
      input({ typedUnits: null, typedText: '', relayReserve: { agglayer: null, epoch: null, usdcx: null } })
    );

    expect(view.relayFee).toEqual({ kind: 'rate', text: NO_FEE_YET });
  });

  it('gives each route row its own reserve', () => {
    const rows = relayRouteRows({
      routes: ['agglayer', 'epoch'],
      selected: 'agglayer',
      chainId: 1,
      amounts: deduct(),
      nameOf: route => route,
      arrivesInOf: route => `${route}-time`
    });

    expect(rows.find(row => row.id === 'agglayer')).toMatchObject({
      received: { amount: ONE - RESERVE, decimals: 18 }
    });
  });
});

describe('relayReviewReceive', () => {
  /** 2 USDC on Circle's executor route: a bridge fee of 0.03 and a relay fee limit of 0.50. */
  const circle = (overrides: Partial<RelayAmountsInput> = {}): RelayAmountsInput =>
    input({
      typedUnits: 2_000_000n,
      typedText: '2',
      sourceDecimals: 6,
      circleExecutor: true,
      circleFee: 30_000n,
      relayReserve: { agglayer: 500_000n, epoch: 500_000n, usdcx: 500_000n },
      ...overrides
    });
  const units = (amount: bigint) => ({ amount, decimals: 6 });

  it('leads with the amount at the estimate and keeps the amount at a capped reserve as the minimum', () => {
    // The estimate is 0.26. Twice the estimate is above the limit, so the reserve is the limit.
    const receive = relayReviewReceive('usdcx', circle(), 260_000n);

    expect(receive.received).toEqual(units(1_710_000n));
    expect(receive.minimum).toEqual(units(1_470_000n));
    expect(receive.feeShare).toBeCloseTo(0.145);
  });

  it('does the same on a 1:1 route', () => {
    expect(relayReviewReceive('agglayer', circle(), 260_000n)).toMatchObject({
      received: units(1_740_000n),
      minimum: units(1_500_000n),
      feeShare: 0.13
    });
  });

  it.each<[string, RelayRoute, Partial<RelayAmountsInput>, bigint | undefined]>([
    ['there is no estimate', 'usdcx', {}, undefined],
    ['the estimate is the reserve', 'usdcx', {}, 500_000n],
    ['the estimate is above the reserve', 'usdcx', {}, 600_000n],
    ['the reserve is 0', 'usdcx', { relayReserve: { agglayer: 0n, epoch: 0n, usdcx: 0n } }, 260_000n],
    ['the route is Epoch', 'epoch', { epochReceive: { units: 1_470_000n, decimals: 6 } }, 260_000n],
    // The estimate would leave an amount, but the reserve does not: the deposit has no fit.
    ['the reserve takes all of the amount', 'usdcx', { typedUnits: 400_000n }, 260_000n]
  ])('gives the amount at the reserve and no minimum when %s', (_case, route, overrides, estimate) => {
    const amounts = circle(overrides);
    const view = relayRouteView(route, amounts);

    expect(relayReviewReceive(route, amounts, estimate)).toEqual({
      received: view.received,
      minimum: undefined,
      feeShare: view.feeShare
    });
  });
});

describe('epochReceiveOf', () => {
  const send = { send: '1', receiveUnits: 999n };

  it('gives the quote while Epoch is chosen and its quote is ready', () => {
    expect(epochReceiveOf('epoch', true, send, 18)).toEqual({ units: 999n, decimals: 18 });
  });

  it.each<[string, RelayRoute, boolean, typeof send | null, number | undefined]>([
    ['another route', 'agglayer', true, send, 18],
    ['a quote that is not ready', 'epoch', false, send, 18],
    ['no quote', 'epoch', true, null, 18],
    ['no Miden token', 'epoch', true, send, undefined]
  ])('gives null for %s', (_name, route, ready, quote, decimals) => {
    expect(epochReceiveOf(route, ready, quote, decimals)).toBeNull();
  });
});

describe('relayRouteRows', () => {
  const nameOf = (route: RelayRoute) => route;
  const arrivesInOf = (route: RelayRoute) => `${route}-time`;

  const rowsOf = (selected: RelayRoute, amounts: RelayAmountsInput, otherAmounts?: RelayAmountsInput) =>
    relayRouteRows({ routes: ['agglayer', 'epoch'], selected, chainId: 1, amounts, otherAmounts, nameOf, arrivesInOf });

  it('puts the route that receives most first, with its time and the chosen one marked', () => {
    const rows = rowsOf('epoch', input({ epochReceive: { units: ONE - 10n ** 15n, decimals: 18 } }));

    expect(rows.map(row => [row.id, row.arrivesIn, row.selected])).toEqual([
      ['agglayer', 'agglayer-time', false],
      ['epoch', 'epoch-time', true]
    ]);
  });

  it('prices the routes that are not chosen from their preview, and the chosen one from its own numbers', () => {
    const preview = input({ epochReceive: { units: 2n * ONE, decimals: 18 } });
    const rows = rowsOf('agglayer', input(), preview);
    expect(rows.map(row => [row.id, row.received])).toEqual([
      ['epoch', { amount: 2n * ONE, decimals: 18 }],
      ['agglayer', { amount: ONE, decimals: 18 }]
    ]);

    const chosen = rowsOf('epoch', input(), preview).find(row => row.id === 'epoch');
    expect(chosen).toMatchObject({ received: undefined, loading: true, unavailable: false });
  });

  it('marks a route unavailable when its solver refuses the amount or its fee takes all of it', () => {
    const refused = input({ epochQuoteFailed: true, epochQuoteRefused: true });
    expect(rowsOf('agglayer', input(), refused).find(row => row.id === 'epoch')?.unavailable).toBe(true);
    // A quote that failed for another reason can still work: the row stays open, with no amount.
    const failed = rowsOf('agglayer', input(), input({ epochQuoteFailed: true })).find(row => row.id === 'epoch');
    expect(failed).toMatchObject({ unavailable: false, received: undefined, loading: false });

    const tooSmall = deduct({ typedUnits: RESERVE, typedText: '0.01' });
    expect(rowsOf('epoch', input(), tooSmall).find(row => row.id === 'agglayer')?.unavailable).toBe(true);
  });

  it('ranks Circle executor and Epoch by what each receives', () => {
    const rows = relayRouteRows({
      routes: ['usdcx', 'epoch'],
      selected: 'epoch',
      chainId: 1,
      amounts: input({
        typedUnits: 1_500_000n,
        typedText: '1.5',
        sourceDecimals: 6,
        circleExecutor: true,
        circleFee: 20_000n,
        epochReceive: { units: 1_495_000n, decimals: 6 }
      }),
      nameOf,
      arrivesInOf
    });

    expect(rows.map(row => row.id)).toEqual(['epoch', 'usdcx']);
  });
});

describe('isEpochQuoteRefused', () => {
  it('reads the refusal of an amount, not another failure', () => {
    expect(isEpochQuoteRefused("Quote isn't available for this intent")).toBe(true);
    expect(isEpochQuoteRefused('Quote is not available for this intent')).toBe(true);
    expect(isEpochQuoteRefused('Failed to fetch')).toBe(false);
    expect(isEpochQuoteRefused(null)).toBe(false);
    expect(isEpochQuoteRefused(undefined)).toBe(false);
  });
});

describe('amount helpers', () => {
  it('writes an amount value as exact text', () => {
    expect(amountValueText({ amount: 1_480_000n, decimals: 6 })).toBe('1.48');
    expect(amountValueText({ amount: '1.5' })).toBe('1.5');
  });

  it('values an amount in USD, or nothing with no amount or no price', () => {
    expect(amountValueUsd({ amount: 1_500_000n, decimals: 6 }, 2)).toBe(3);
    expect(amountValueUsd(undefined, 2)).toBeUndefined();
    expect(amountValueUsd({ amount: '1' }, undefined)).toBeUndefined();
  });

  it('gives base units with their decimals', () => {
    expect(unitsValue(5n, 6)).toEqual({ amount: 5n, decimals: 6 });
    expect(unitsValue(null, 6)).toBeUndefined();
  });
});
