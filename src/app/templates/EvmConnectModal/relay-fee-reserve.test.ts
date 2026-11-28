import type { BatchCall } from 'lib/evm-relay/batch';
import { RelayApiError, RelayRefusedError } from 'lib/evm-relay/errors';
import type { RelayCheckedQuote } from 'lib/evm-relay/quote';
import type { RelaySource } from 'lib/evm-relay/source';
import { FEE_RECIPIENT, NATIVE, QUOTE_PROOF, RELAY_ADDRESS, USDC, USDC_VALUE } from 'lib/evm-relay/testing';

import {
  estimatedReservePerRelay,
  feeReserveFieldOf,
  RELAY_ESTIMATE_MARGIN,
  RELAY_FEE_RESERVE_OFF,
  type RelayEstimateState,
  type RelayFeeLimit,
  relayFeeReserveOf,
  recordedFeeReserveOf,
  relayBridgeAmountText,
  relayBridgeAmountsOf,
  relayBridgeUnitsOf,
  relayBridgeUnitsOrNull,
  relayCountOf,
  relayFeeHooks,
  RelayFeeRefusedError,
  relayFeeRefusalOf,
  type RelayFeeReserve,
  type RelayFeeTexts,
  relayGasModeOf,
  relayReservesOf,
  relayReserveUnavailableOf
} from './relay-fee-reserve';

const SOURCE: RelaySource = { accountPublicKey: 'mtst1account', address: RELAY_ADDRESS };
const TEXTS: RelayFeeTexts = {
  'above-reserve': 'above the review',
  'price-unavailable': 'no price',
  'token-not-accepted': 'not this token'
};
const CALL: BatchCall = { to: USDC, value: 0n, data: '0x' };

const checkedQuote = (fee: bigint): RelayCheckedQuote => ({
  chainId: 8453,
  token: USDC,
  recipient: FEE_RECIPIENT,
  fee,
  ...QUOTE_PROOF,
  tokenValue: USDC_VALUE
});

describe('relayGasModeOf', () => {
  it('prefers the arrival read, then the flow, then sponsor, and is sponsor for an external wallet', () => {
    expect(relayGasModeOf(true, 'deduct', 'sponsor')).toBe('deduct');
    expect(relayGasModeOf(true, null, 'deduct')).toBe('deduct');
    expect(relayGasModeOf(true, null, undefined)).toBe('sponsor');
    expect(relayGasModeOf(false, 'deduct', 'deduct')).toBe('sponsor');
  });
});

describe('relayCountOf', () => {
  it('counts one batch on Agglayer and Circle, two Epoch sends for an ERC-20 and one for the native coin', () => {
    expect(relayCountOf('agglayer', USDC)).toBe(1);
    expect(relayCountOf('usdcx', USDC)).toBe(1);
    expect(relayCountOf('epoch', USDC)).toBe(2);
    expect(relayCountOf('epoch', NATIVE)).toBe(1);
    expect(relayCountOf('epoch', undefined)).toBe(2);
  });
});

describe('relayFeeReserveOf: the reserve of one relay of each route', () => {
  const limit: RelayFeeLimit = { status: 'ready', unitsPerRelay: 50_000n };
  const NONE: RelayEstimateState = { kind: 'none' };
  const states = (agglayer: RelayEstimateState, usdcx: RelayEstimateState = NONE) => ({
    agglayer,
    epoch: NONE,
    usdcx
  });

  it('takes the estimate times the margin, never above the fee limit', () => {
    expect(RELAY_ESTIMATE_MARGIN).toBe(2n);
    expect(estimatedReservePerRelay(50_000n, 10_000n)).toBe(20_000n);
    expect(estimatedReservePerRelay(50_000n, 25_000n)).toBe(50_000n);
    expect(estimatedReservePerRelay(50_000n, 40_000n)).toBe(50_000n);
  });

  it('gives each route its own reserve: the estimate, the limit with no estimate or after a failed one', () => {
    expect(relayFeeReserveOf(limit, states({ kind: 'fee', fee: 10_000n }, { kind: 'failed' }))).toEqual({
      status: 'ready',
      perRelay: { agglayer: 20_000n, epoch: 50_000n, usdcx: 50_000n }
    });
  });

  it('has no reserve for a route whose first estimate is in flight', () => {
    expect(relayFeeReserveOf(limit, states({ kind: 'pending' })).perRelay).toEqual({
      agglayer: null,
      epoch: 50_000n,
      usdcx: 50_000n
    });
  });

  it('is unavailable when an estimate finds no price of the token, and follows the limit read otherwise', () => {
    expect(relayFeeReserveOf(limit, states({ kind: 'no-price' })).status).toBe('unavailable');
    expect(relayFeeReserveOf({ status: 'loading', unitsPerRelay: 0n }, states(NONE)).status).toBe('loading');
    expect(relayFeeReserveOf({ status: 'off', unitsPerRelay: 0n }, states(NONE))).toEqual(RELAY_FEE_RESERVE_OFF);
  });
});

describe('relayReservesOf', () => {
  const ready: RelayFeeReserve = { status: 'ready', perRelay: { agglayer: 20_000n, epoch: 50_000n, usdcx: 50_000n } };
  const unknownPerRelay = { agglayer: 0n, epoch: 0n, usdcx: 0n };

  it('keeps no reserve in sponsor mode', () => {
    expect(relayReservesOf(RELAY_FEE_RESERVE_OFF, USDC, null)).toEqual({ agglayer: 0n, epoch: 0n, usdcx: 0n });
  });

  it('keeps the reserve of one relay of the route for each relay of the route', () => {
    expect(relayReservesOf(ready, USDC, null)).toEqual({ agglayer: 20_000n, epoch: 100_000n, usdcx: 50_000n });
    expect(relayReservesOf(ready, NATIVE, null).epoch).toBe(50_000n);
  });

  it('knows no reserve of a route whose estimate is in flight', () => {
    const pending: RelayFeeReserve = { status: 'ready', perRelay: { agglayer: null, epoch: 50_000n, usdcx: 50_000n } };
    expect(relayReservesOf(pending, USDC, null)).toEqual({ agglayer: null, epoch: 100_000n, usdcx: 50_000n });
  });

  it('knows no reserve while the price loads or when it cannot be read', () => {
    const unknown = { agglayer: null, epoch: null, usdcx: null };
    expect(relayReservesOf({ status: 'loading', perRelay: unknownPerRelay }, USDC, null)).toEqual(unknown);
    expect(relayReservesOf({ status: 'unavailable', perRelay: unknownPerRelay }, USDC, null)).toEqual(unknown);
  });

  it('uses the reserve of a pending deposit, and 0 for a record without one', () => {
    expect(relayReservesOf(ready, USDC, { feeReserveBaseUnits: '70000' })).toEqual({
      agglayer: 70_000n,
      epoch: 70_000n,
      usdcx: 70_000n
    });
    expect(relayReservesOf(ready, USDC, {}).agglayer).toBe(0n);
    expect(recordedFeeReserveOf({})).toBe(0n);
  });

  it('reads the reserve as unavailable on the amount step only', () => {
    const unavailable: RelayFeeReserve = { status: 'unavailable', perRelay: unknownPerRelay };
    expect(relayReserveUnavailableOf(unavailable, null)).toBe(true);
    expect(relayReserveUnavailableOf(unavailable, {})).toBe(false);
    expect(relayReserveUnavailableOf(ready, null)).toBe(false);
  });
});

describe('the bridged amount', () => {
  it('is the typed amount less the reserve, or null when the reserve takes all of it', () => {
    expect(relayBridgeUnitsOf(1_000_000n, 0n)).toBe(1_000_000n);
    expect(relayBridgeUnitsOf(0n, 0n)).toBe(0n);
    expect(relayBridgeUnitsOf(1_000_000n, 50_000n)).toBe(950_000n);
    expect(relayBridgeUnitsOf(50_000n, 50_000n)).toBeNull();
    expect(relayBridgeUnitsOrNull(null, 0n)).toBeNull();
    expect(relayBridgeUnitsOrNull(1n, null)).toBeNull();
  });

  it('keeps the typed text itself with no reserve, and gives the rest as text', () => {
    expect(relayBridgeAmountText(' 1.5 ', 6, 0n)).toBe(' 1.5 ');
    expect(relayBridgeAmountText('1.5', 6, 50_000n)).toBe('1.45');
    expect(relayBridgeAmountText('1.5', 6, null)).toBe('');
    expect(relayBridgeAmountText('0.05', 6, 50_000n)).toBe('');
    expect(relayBridgeAmountText('many', 6, 50_000n)).toBe('');
    expect(relayBridgeAmountsOf('1.5', 6, { agglayer: 50_000n, epoch: 100_000n, usdcx: 0n })).toEqual({
      agglayer: '1.45',
      epoch: '1.4',
      usdcx: '1.5'
    });
  });

  it('records a reserve above 0 only', () => {
    expect(feeReserveFieldOf(0n)).toEqual({});
    expect(feeReserveFieldOf(null)).toEqual({});
    expect(feeReserveFieldOf(70_000n)).toEqual({ feeReserveBaseUnits: '70000' });
  });
});

describe('relayFeeRefusalOf', () => {
  it('names the fee refusals and nothing else', () => {
    expect(relayFeeRefusalOf(new RelayRefusedError('fee-not-accepted'))).toBe('above-reserve');
    expect(relayFeeRefusalOf(new RelayRefusedError('fee-price-unavailable'))).toBe('price-unavailable');
    expect(relayFeeRefusalOf(new RelayRefusedError('no-fee'))).toBe('token-not-accepted');
    expect(relayFeeRefusalOf(new RelayApiError('fee_token_not_accepted', 400, 'no'))).toBe('token-not-accepted');
    expect(relayFeeRefusalOf(new RelayFeeRefusedError('above-reserve', 'text'))).toBe('above-reserve');
    expect(relayFeeRefusalOf(new RelayRefusedError('quote-expired'))).toBeUndefined();
    expect(relayFeeRefusalOf(new RelayApiError('simulation_failed', 409, 'no'))).toBeUndefined();
    expect(relayFeeRefusalOf(new Error('other'))).toBeUndefined();
  });
});

describe('relayFeeHooks', () => {
  const hooks = (quote: jest.Mock, overrides: Partial<Parameters<typeof relayFeeHooks>[0]> = {}) =>
    relayFeeHooks({
      gasMode: 'deduct',
      source: SOURCE,
      chainId: 8453,
      feeToken: { address: USDC, decimals: 6 },
      reserveUnits: 100_000n,
      relays: 2,
      texts: TEXTS,
      quote,
      ...overrides
    });

  it('gives no hook in sponsor mode', () => {
    expect(hooks(jest.fn(), { gasMode: 'sponsor' })).toEqual({});
  });

  it('quotes the calls of each send in the source token and gives the checked fee', async () => {
    const quote = jest.fn().mockResolvedValue(checkedQuote(30_000n));
    const { feeFor } = hooks(quote);

    await expect(feeFor?.([CALL])).resolves.toEqual({
      token: USDC,
      amount: 30_000n,
      tokenValue: USDC_VALUE,
      quote: QUOTE_PROOF
    });
    expect(quote).toHaveBeenCalledWith(SOURCE, 8453, [CALL], { address: USDC, decimals: 6 });
  });

  it('refuses a fee above the reserve of one relay before anything is signed', async () => {
    const { feeFor } = hooks(jest.fn().mockResolvedValue(checkedQuote(50_001n)));

    await expect(feeFor?.([CALL])).rejects.toMatchObject({ refusal: 'above-reserve', message: 'above the review' });
  });

  it('refuses a fee that takes the sum of the fees above the reserve', async () => {
    const quote = jest.fn().mockResolvedValue(checkedQuote(50_000n));
    const { feeFor } = hooks(quote);

    await feeFor?.([CALL]);
    await feeFor?.([CALL]);
    await expect(feeFor?.([CALL])).rejects.toBeInstanceOf(RelayFeeRefusedError);
  });

  it('refuses every fee with no known reserve', async () => {
    const { feeFor } = hooks(jest.fn().mockResolvedValue(checkedQuote(1n)), { reserveUnits: null });

    await expect(feeFor?.([CALL])).rejects.toMatchObject({ refusal: 'above-reserve' });
  });

  it('gives a fee refusal of the quote its user text, with the relay error as its cause', async () => {
    const cause = new RelayRefusedError('fee-price-unavailable');
    const { feeFor } = hooks(jest.fn().mockRejectedValue(cause));

    await expect(feeFor?.([CALL])).rejects.toMatchObject({ refusal: 'price-unavailable', message: 'no price', cause });
  });

  it('passes every other quote error as it is', async () => {
    const error = new RelayApiError('simulation_failed', 409, 'the calls revert');
    const { feeFor } = hooks(jest.fn().mockRejectedValue(error));

    await expect(feeFor?.([CALL])).rejects.toBe(error);
  });

  it('refuses a fee token that is not an address', async () => {
    const quote = jest.fn();
    const { feeFor } = hooks(quote, { feeToken: { address: undefined, decimals: 6 } });

    await expect(feeFor?.([CALL])).rejects.toMatchObject({ refusal: 'token-not-accepted' });
    expect(quote).not.toHaveBeenCalled();
  });
});
