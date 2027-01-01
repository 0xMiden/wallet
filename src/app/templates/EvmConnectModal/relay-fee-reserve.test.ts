import type { BatchCall } from 'lib/evm-relay/batch';
import { RelayApiError, RelayRefusedError } from 'lib/evm-relay/errors';
import type { RelayReviewedFee } from 'lib/evm-relay/guards';
import { type RelayCheckedQuote, relayQuoteFee } from 'lib/evm-relay/quote';
import type { RelaySource } from 'lib/evm-relay/source';
import { FEE_RECIPIENT, NATIVE, QUOTE_PROOF, RELAY_ADDRESS, USDC, USDC_VALUE } from 'lib/evm-relay/testing';

import {
  arrivalFeesFor,
  arrivalFeeUnits,
  estimatedReservePerRelay,
  feeReserveFieldOf,
  PREPARED_FEE_MIN_SECONDS,
  type RelayArrivalFees,
  type RelayBlockCause,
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
  type RelayFeeRefusal,
  RelayFeeRefusedError,
  relayFeeRefusalOf,
  type RelayFeeReserve,
  type RelayFeeTexts,
  relayBlockCauseOf,
  relayCheckPendingOf,
  relayGasModeOf,
  relayReserveCauseOf,
  relayReservesOf,
  relayReserveUnavailableOf,
  relaySponsorReserveOf,
  type ReservedDeposit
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

// The signed fee of the one relay that is still to send, as the exact fees of a deposit give it.
const PREPARED: RelayReviewedFee = { token: USDC, amount: 30_000n, tokenValue: USDC_VALUE, quote: QUOTE_PROOF };
const DEPOSIT: ReservedDeposit = { id: 'deposit-1', feeReserveBaseUnits: '100000' };
const ARRIVAL: RelayArrivalFees = { depositId: 'deposit-1', route: 'epoch', paidUnits: 20_000n, fee: PREPARED };

describe('relayGasModeOf', () => {
  it('prefers the arrival read, then the flow, then sponsor, and is sponsor for an external wallet', () => {
    expect(relayGasModeOf(true, 'deduct', 'sponsor')).toBe('deduct');
    expect(relayGasModeOf(true, null, 'deduct')).toBe('deduct');
    expect(relayGasModeOf(true, null, undefined)).toBe('sponsor');
    expect(relayGasModeOf(false, 'deduct', 'deduct')).toBe('sponsor');
  });
});

describe('relayCountOf', () => {
  it('counts one batch on each route: the Epoch approval and deposit go as one EIP-5792 batch', () => {
    expect(relayCountOf('agglayer', USDC)).toBe(1);
    expect(relayCountOf('usdcx', USDC)).toBe(1);
    expect(relayCountOf('epoch', USDC)).toBe(1);
    expect(relayCountOf('epoch', NATIVE)).toBe(1);
    expect(relayCountOf('epoch', undefined)).toBe(1);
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
    const noPrice = relayFeeReserveOf(limit, states({ kind: 'no-price' }));
    expect(noPrice).toEqual({
      status: 'unavailable',
      perRelay: { agglayer: 0n, epoch: 0n, usdcx: 0n },
      reserveCause: 'estimate_no_price'
    });
    expect(relayReserveCauseOf(noPrice, null)).toBe('estimate_no_price');
    expect(relayReserveCauseOf(noPrice, {})).toBe('unknown');

    const limitUnavailable = relayFeeReserveOf(
      { status: 'unavailable', unitsPerRelay: 0n, reserveCause: 'faucet_unlisted' },
      states(NONE)
    );
    expect(limitUnavailable).toEqual({
      status: 'unavailable',
      perRelay: { agglayer: 0n, epoch: 0n, usdcx: 0n },
      reserveCause: 'faucet_unlisted'
    });
    expect(relayReserveCauseOf(limitUnavailable, null)).toBe('faucet_unlisted');

    const withoutCause = relayFeeReserveOf({ status: 'unavailable', unitsPerRelay: 0n }, states(NONE));
    expect(withoutCause).toEqual({
      status: 'unavailable',
      perRelay: { agglayer: 0n, epoch: 0n, usdcx: 0n }
    });
    expect(relayReserveCauseOf(withoutCause, null)).toBe('unknown');

    const loading = relayFeeReserveOf({ status: 'loading', unitsPerRelay: 0n }, states(NONE));
    expect(loading.status).toBe('loading');
    expect(relayReserveCauseOf(loading, null)).toBe('unknown');
    expect(relayFeeReserveOf({ status: 'off', unitsPerRelay: 0n }, states(NONE))).toEqual(RELAY_FEE_RESERVE_OFF);
  });

  it('is unavailable with the cause when an estimate shows that the relay cannot run a deposit', () => {
    const blocked = relayFeeReserveOf(
      limit,
      states({ kind: 'fee', fee: 10_000n }, { kind: 'blocked', cause: 'relayer-unfunded' })
    );
    expect(blocked.status).toBe('unavailable');
    expect(blocked.blocked).toBe('relayer-unfunded');
    expect(blocked.reserveCause).toBeUndefined();
    expect(relayReserveCauseOf(blocked, null)).toBe('unknown');
    // The amount step names the cause for a new deposit only: a pending deposit has its funds at the address already.
    expect(relayBlockCauseOf(blocked, null)).toBe('relayer-unfunded');
    expect(relayBlockCauseOf(blocked, {})).toBeUndefined();
    expect(relayReserveUnavailableOf(blocked, null)).toBe(true);
    // A reserve with no price of the token is unavailable with no cause.
    expect(relayBlockCauseOf(relayFeeReserveOf(limit, states({ kind: 'no-price' })), null)).toBeUndefined();
  });
});

describe('relaySponsorReserveOf', () => {
  it('is off with no fee when the check found no cause, and when no check is wanted', () => {
    expect(relaySponsorReserveOf({ cause: undefined }, true)).toBe(RELAY_FEE_RESERVE_OFF);
    expect(relaySponsorReserveOf(undefined, false)).toBe(RELAY_FEE_RESERVE_OFF);
    expect(relayCheckPendingOf(RELAY_FEE_RESERVE_OFF, null)).toBe(false);
    expect(relayReservesOf(RELAY_FEE_RESERVE_OFF, USDC, null)).toEqual({ agglayer: 0n, epoch: 0n, usdcx: 0n });
  });

  it('waits for the first answer of a wanted check, with no fee and no cause', () => {
    const checking = relaySponsorReserveOf(undefined, true);
    expect(checking).toEqual({ status: 'off', perRelay: { agglayer: 0n, epoch: 0n, usdcx: 0n }, checking: true });
    // Only a new deposit waits: a pending deposit has its funds at the address already.
    expect(relayCheckPendingOf(checking, null)).toBe(true);
    expect(relayCheckPendingOf(checking, {})).toBe(false);
    expect(relayBlockCauseOf(checking, null)).toBeUndefined();
    expect(relayReserveUnavailableOf(checking, null)).toBe(false);
  });

  it.each<RelayBlockCause>(['relayer-unfunded', 'config-mismatch'])(
    'is unavailable with the cause %s, so the amount step refuses a new deposit',
    cause => {
      const blocked = relaySponsorReserveOf({ cause }, true);
      expect(blocked.status).toBe('unavailable');
      expect(relayBlockCauseOf(blocked, null)).toBe(cause);
      expect(relayCheckPendingOf(blocked, null)).toBe(false);
      // No route has an amount to bridge, so the review cannot start.
      expect(relayReservesOf(blocked, USDC, null)).toEqual({ agglayer: null, epoch: null, usdcx: null });
      // A pending deposit keeps the reserve of its record and names no cause.
      expect(relayBlockCauseOf(blocked, {})).toBeUndefined();
      expect(relayReservesOf(blocked, USDC, {})).toEqual({ agglayer: 0n, epoch: 0n, usdcx: 0n });
    }
  );
});

describe('arrivalFeesFor', () => {
  it('gives nothing with no deposit or no arrival', () => {
    expect(arrivalFeesFor(null, ARRIVAL)).toBeUndefined();
    expect(arrivalFeesFor(DEPOSIT, null)).toBeUndefined();
    expect(arrivalFeesFor(DEPOSIT, undefined)).toBeUndefined();
  });

  it('gives nothing for a deposit with no id or with another id', () => {
    expect(arrivalFeesFor({ feeReserveBaseUnits: '100000' }, ARRIVAL)).toBeUndefined();
    expect(arrivalFeesFor({ ...DEPOSIT, id: 'deposit-2' }, ARRIVAL)).toBeUndefined();
  });

  it('gives the arrival itself for the deposit that it is for', () => {
    expect(arrivalFeesFor(DEPOSIT, ARRIVAL)).toBe(ARRIVAL);
  });
});

describe('arrivalFeeUnits', () => {
  it('is the fee paid already and the fee to pay', () => {
    expect(arrivalFeeUnits(ARRIVAL)).toBe(50_000n);
    expect(arrivalFeeUnits({ paidUnits: 0n, fee: PREPARED })).toBe(30_000n);
  });
});

describe('relayReservesOf', () => {
  const ready: RelayFeeReserve = { status: 'ready', perRelay: { agglayer: 20_000n, epoch: 50_000n, usdcx: 50_000n } };
  const unknownPerRelay = { agglayer: 0n, epoch: 0n, usdcx: 0n };

  it('keeps no reserve in sponsor mode', () => {
    expect(relayReservesOf(RELAY_FEE_RESERVE_OFF, USDC, null)).toEqual({ agglayer: 0n, epoch: 0n, usdcx: 0n });
  });

  it('keeps the reserve of one relay for each route: each route sends one batch', () => {
    expect(relayReservesOf(ready, USDC, null)).toEqual({ agglayer: 20_000n, epoch: 50_000n, usdcx: 50_000n });
    expect(relayReservesOf(ready, NATIVE, null).epoch).toBe(50_000n);
  });

  it('knows no reserve of a route whose estimate is in flight', () => {
    const pending: RelayFeeReserve = { status: 'ready', perRelay: { agglayer: null, epoch: 50_000n, usdcx: 50_000n } };
    expect(relayReservesOf(pending, USDC, null)).toEqual({ agglayer: null, epoch: 50_000n, usdcx: 50_000n });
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

  it('uses the exact fees of the arrival for its route, and the recorded reserve for the other routes', () => {
    expect(relayReservesOf(ready, USDC, DEPOSIT, ARRIVAL)).toEqual({
      agglayer: 100_000n,
      epoch: 50_000n,
      usdcx: 100_000n
    });
    expect(relayReservesOf(ready, USDC, DEPOSIT, { ...ARRIVAL, route: 'agglayer', paidUnits: 0n })).toEqual({
      agglayer: 30_000n,
      epoch: 100_000n,
      usdcx: 100_000n
    });
  });

  it('keeps the recorded reserve when the arrival is for another deposit', () => {
    const recorded = { agglayer: 100_000n, epoch: 100_000n, usdcx: 100_000n };
    expect(relayReservesOf(ready, USDC, DEPOSIT, { ...ARRIVAL, depositId: 'deposit-2' })).toEqual(recorded);
    expect(relayReservesOf(ready, USDC, { feeReserveBaseUnits: '100000' }, ARRIVAL)).toEqual(recorded);
  });

  it('does not read the arrival with no pending deposit', () => {
    expect(relayReservesOf(ready, USDC, null, ARRIVAL)).toEqual(relayReservesOf(ready, USDC, null));
    expect(relayReservesOf(RELAY_FEE_RESERVE_OFF, USDC, null, ARRIVAL)).toEqual({ agglayer: 0n, epoch: 0n, usdcx: 0n });
  });

  it('gives the same reserves with no arrival as the three-argument form', () => {
    expect(relayReservesOf(ready, USDC, DEPOSIT)).toEqual({ agglayer: 100_000n, epoch: 100_000n, usdcx: 100_000n });
    expect(relayReservesOf(ready, USDC, DEPOSIT, null)).toEqual(relayReservesOf(ready, USDC, DEPOSIT));
    expect(relayReservesOf(ready, USDC, null, null)).toEqual(relayReservesOf(ready, USDC, null));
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

  it('counts a renewed fee in the place of the fee that it replaces', async () => {
    const quote = jest.fn().mockResolvedValue(checkedQuote(50_000n));
    const { feeFor } = hooks(quote);

    const first = await feeFor?.([CALL]);
    const renewed = await feeFor?.([CALL], first);
    await expect(feeFor?.([CALL], renewed)).resolves.toEqual(relayQuoteFee(checkedQuote(50_000n)));
    // Only one fee of 50 000 is counted, so one more send still fits the reserve of 100 000.
    await feeFor?.([CALL]);
    await expect(feeFor?.([CALL])).rejects.toMatchObject({ refusal: 'above-reserve' });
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

  it('takes the reserve path when the prepared fee is undefined', async () => {
    const { feeFor } = hooks(jest.fn().mockResolvedValue(checkedQuote(50_001n)), { prepared: undefined });

    await expect(feeFor?.([CALL])).rejects.toMatchObject({ refusal: 'above-reserve' });
  });

  describe('with a prepared fee', () => {
    // `validUntil` is in seconds and `now` is in milliseconds. At this time the quote is valid for exactly
    // `PREPARED_FEE_MIN_SECONDS` more.
    const BOUNDARY_MS = (QUOTE_PROOF.validUntil - PREPARED_FEE_MIN_SECONDS) * 1000;
    const prepared = (quote: jest.Mock, nowMs: number, overrides: Partial<Parameters<typeof relayFeeHooks>[0]> = {}) =>
      hooks(quote, { prepared: PREPARED, now: () => nowMs, ...overrides });

    it('pays the prepared fee itself while its quote is valid for more than the minimum, with no quote', async () => {
      const quote = jest.fn();
      const { feeFor } = prepared(quote, BOUNDARY_MS - 1);

      await expect(feeFor?.([CALL])).resolves.toBe(PREPARED);
      expect(quote).not.toHaveBeenCalled();
    });

    it.each<[string, bigint]>([
      ['equal to', 30_000n],
      ['below', 20_000n]
    ])('asks for a new quote at the minimum, and takes a fee %s the prepared fee', async (_name, fee) => {
      const quote = jest.fn().mockResolvedValue(checkedQuote(fee));
      const { feeFor } = prepared(quote, BOUNDARY_MS);

      const paid = await feeFor?.([CALL]);
      expect(paid).toEqual(relayQuoteFee(checkedQuote(fee)));
      expect(paid).not.toBe(PREPARED);
      expect(quote).toHaveBeenCalledTimes(1);
      expect(quote).toHaveBeenCalledWith(SOURCE, 8453, [CALL], { address: USDC, decimals: 6 });
    });

    it('asks for a new quote when the prepared quote is past its time', async () => {
      const quote = jest.fn().mockResolvedValue(checkedQuote(30_000n));
      const { feeFor } = prepared(quote, QUOTE_PROOF.validUntil * 1000 + 1);

      await expect(feeFor?.([CALL])).resolves.toEqual(relayQuoteFee(checkedQuote(30_000n)));
      expect(quote).toHaveBeenCalledTimes(1);
    });

    it('refuses a new fee above the prepared fee before anything is signed', async () => {
      const { feeFor } = prepared(jest.fn().mockResolvedValue(checkedQuote(30_001n)), BOUNDARY_MS);

      const refusal = feeFor?.([CALL]);
      await expect(refusal).rejects.toBeInstanceOf(RelayFeeRefusedError);
      await expect(refusal).rejects.toMatchObject({ refusal: 'above-reserve', message: 'above the review' });
    });

    it('refuses a second send after the prepared fee', async () => {
      const quote = jest.fn();
      const { feeFor } = prepared(quote, BOUNDARY_MS - 1);

      await expect(feeFor?.([CALL])).resolves.toBe(PREPARED);
      await expect(feeFor?.([CALL])).rejects.toMatchObject({ refusal: 'above-reserve', message: 'above the review' });
      expect(quote).not.toHaveBeenCalled();
    });

    it('asks for a new quote for a renewal of the fee of the same send, also while the prepared quote is valid', async () => {
      const quote = jest.fn().mockResolvedValue(checkedQuote(30_000n));
      const { feeFor } = prepared(quote, BOUNDARY_MS - 1);

      await expect(feeFor?.([CALL])).resolves.toBe(PREPARED);
      await expect(feeFor?.([CALL], PREPARED)).resolves.toEqual(relayQuoteFee(checkedQuote(30_000n)));
      expect(quote).toHaveBeenCalledTimes(1);
    });

    it('refuses a renewed fee above the prepared fee', async () => {
      const { feeFor } = prepared(jest.fn().mockResolvedValue(checkedQuote(30_001n)), BOUNDARY_MS - 1);

      await feeFor?.([CALL]);
      await expect(feeFor?.([CALL], PREPARED)).rejects.toMatchObject({ refusal: 'above-reserve' });
    });

    it('refuses a second send after a new quote', async () => {
      const quote = jest.fn().mockResolvedValue(checkedQuote(20_000n));
      const { feeFor } = prepared(quote, BOUNDARY_MS);

      await feeFor?.([CALL]);
      await expect(feeFor?.([CALL])).rejects.toMatchObject({ refusal: 'above-reserve', message: 'above the review' });
      expect(quote).toHaveBeenCalledTimes(1);
    });

    it.each<[string, Error, RelayFeeRefusal, string]>([
      ['fee-not-accepted', new RelayRefusedError('fee-not-accepted'), 'above-reserve', 'above the review'],
      ['fee-price-unavailable', new RelayRefusedError('fee-price-unavailable'), 'price-unavailable', 'no price'],
      ['no-fee', new RelayRefusedError('no-fee'), 'token-not-accepted', 'not this token'],
      [
        'fee_token_not_accepted',
        new RelayApiError('fee_token_not_accepted', 400, 'no'),
        'token-not-accepted',
        'not this token'
      ]
    ])('gives a relay refusal %s of the new quote its fee refusal', async (_name, cause, refusal, message) => {
      const { feeFor } = prepared(jest.fn().mockRejectedValue(cause), BOUNDARY_MS);

      await expect(feeFor?.([CALL])).rejects.toMatchObject({ refusal, message, cause });
    });

    it('passes every other error of the new quote as it is', async () => {
      const error = new RelayApiError('simulation_failed', 409, 'the calls revert');
      const { feeFor } = prepared(jest.fn().mockRejectedValue(error), BOUNDARY_MS);

      await expect(feeFor?.([CALL])).rejects.toBe(error);
    });

    it('gives no hook in sponsor mode', () => {
      expect(prepared(jest.fn(), BOUNDARY_MS - 1, { gasMode: 'sponsor' })).toEqual({});
      expect(hooks(jest.fn(), { gasMode: 'sponsor', prepared: undefined })).toEqual({});
    });

    it.each<[string, string | undefined]>([
      ['no address', undefined],
      ['text that is not an address', 'usdc']
    ])('does not use the prepared fee for a fee token with %s', async (_name, address) => {
      const quote = jest.fn();
      const { feeFor } = prepared(quote, BOUNDARY_MS - 1, { feeToken: { address, decimals: 6 } });

      await expect(feeFor?.([CALL])).rejects.toMatchObject({
        refusal: 'token-not-accepted',
        message: 'not this token'
      });
      expect(quote).not.toHaveBeenCalled();
    });
  });
});
