import type { Address } from 'viem';

import { RelayMismatchError, RelayRefusedError } from './errors';
import {
  SHIELD_MAX_FEE_MICRO_USD,
  assertFeeWithinCap,
  assertRelayAccountMatches,
  assertRelayEstimateMatches,
  assertRelayJobMatches,
  assertRelayQuoteMatches,
  assertRelayTakesFeeToken,
  assertShieldFeeWithinCap,
  deductFeeRecipient,
  relayFeeMicroUsd,
  relayFeeToken,
  type RelayFeeTokenValue,
  relayMaxFeeUnits
} from './guards';
import {
  CHAIN,
  EXECUTOR,
  FEE_RECIPIENT,
  JOB_ID,
  NATIVE,
  NATIVE_VALUE,
  QUOTE_PROOF,
  RELAY_ADDRESS,
  SALT,
  TX_HASH,
  USDC,
  USDC_VALUE,
  upperHex
} from './testing';
import type { RelayAccount, RelayFeeEstimate, RelayJob, RelayQuote } from './types';

function account(overrides: Partial<RelayAccount> = {}): RelayAccount {
  return {
    chainId: 8453,
    address: RELAY_ADDRESS,
    mode: 'sponsor',
    executor: EXECUTOR,
    feeRecipient: null,
    needsAuthorization: false,
    authorizationNonce: 4,
    salt: SALT,
    sequence: 0n,
    feeTokens: [],
    allowedTargets: null,
    balances: [],
    relayerFunded: null,
    ...overrides
  };
}

function deduct(feeTokens: Address[] = [NATIVE, USDC]): RelayAccount {
  return account({ mode: 'deduct', feeRecipient: FEE_RECIPIENT, feeTokens });
}

describe('assertRelayAccountMatches', () => {
  it('accepts a matching sponsor account, in any address case', () => {
    expect(() => assertRelayAccountMatches(account(), CHAIN, RELAY_ADDRESS)).not.toThrow();
    expect(() => assertRelayAccountMatches(account(), CHAIN, upperHex(RELAY_ADDRESS))).not.toThrow();
  });

  it('accepts a matching deduct account, with or without fee tokens', () => {
    expect(() => assertRelayAccountMatches(deduct(), CHAIN, RELAY_ADDRESS)).not.toThrow();
    const noFees = account({ mode: 'deduct', feeRecipient: FEE_RECIPIENT });
    expect(() => assertRelayAccountMatches(noFees, CHAIN, RELAY_ADDRESS)).not.toThrow();
  });

  it.each([
    ['another chain', account({ chainId: 1 })],
    ['another address', account({ address: FEE_RECIPIENT })],
    ['another executor', account({ executor: FEE_RECIPIENT })],
    ['a sponsor account with a fee recipient', account({ feeRecipient: FEE_RECIPIENT })],
    ['a sponsor account with a fee token', account({ feeTokens: [NATIVE] })],
    ['a deduct account without a fee recipient', account({ mode: 'deduct' })],
    ['a deduct account with the zero fee recipient', account({ mode: 'deduct', feeRecipient: NATIVE })],
    ['a deduct account with another fee recipient', account({ mode: 'deduct', feeRecipient: EXECUTOR })]
  ])('refuses %s', (_name, value) => {
    expect(() => assertRelayAccountMatches(value, CHAIN, RELAY_ADDRESS)).toThrow(RelayMismatchError);
  });

  it('takes the executor as the fee recipient on a chain without a configured fee recipient', () => {
    const chain = { ...CHAIN, feeRecipient: undefined };
    const toExecutor = account({ mode: 'deduct', feeRecipient: upperHex(EXECUTOR), feeTokens: [NATIVE, USDC] });
    expect(() => assertRelayAccountMatches(toExecutor, chain, RELAY_ADDRESS)).not.toThrow();
    // Another recipient is refused, also the one that another config names.
    expect(() => assertRelayAccountMatches(deduct(), chain, RELAY_ADDRESS)).toThrow(RelayMismatchError);
    expect(() => assertRelayAccountMatches(account(), chain, RELAY_ADDRESS)).not.toThrow();
  });

  it('refuses a gas mode that it does not know', () => {
    const value = account();
    Reflect.set(value, 'mode', 'free');
    expect(() => assertRelayAccountMatches(value, CHAIN, RELAY_ADDRESS)).toThrow('the gas mode is not known');
  });
});

describe('deductFeeRecipient', () => {
  it('gives the configured fee recipient when the account names it, in any case', () => {
    expect(deductFeeRecipient(account({ mode: 'deduct', feeRecipient: upperHex(FEE_RECIPIENT) }), CHAIN)).toBe(
      FEE_RECIPIENT
    );
  });

  it('gives the executor on a chain without a configured fee recipient, and refuses another recipient', () => {
    const chain = { ...CHAIN, feeRecipient: undefined };
    expect(deductFeeRecipient(account({ mode: 'deduct', feeRecipient: EXECUTOR }), chain)).toBe(EXECUTOR);
    expect(() => deductFeeRecipient(deduct(), chain)).toThrow('the fee recipient is not the configured fee recipient');
  });
});

/** The thrown value of `run`, or undefined. */
function thrown(run: () => void): unknown {
  try {
    run();
  } catch (caught) {
    return caught;
  }
  return undefined;
}

describe('assertRelayQuoteMatches', () => {
  const NOW = 1_800_000_000;
  function quote(overrides: Partial<RelayQuote> = {}): RelayQuote {
    return {
      chainId: 8453,
      token: USDC,
      recipient: FEE_RECIPIENT,
      fee: 1000n,
      ...QUOTE_PROOF,
      ...overrides
    };
  }

  it.each([
    ['below the limit', 1n],
    ['at the limit', 50_000n]
  ])('accepts a fee %s, for the asked token and the configured recipient in any case', (_name, fee) => {
    const value = quote({ fee, token: USDC, recipient: upperHex(FEE_RECIPIENT) });
    expect(() => assertRelayQuoteMatches(value, CHAIN, upperHex(USDC), USDC_VALUE, NOW)).not.toThrow();
  });

  it('accepts a quote that is valid for one more second', () => {
    expect(() => assertRelayQuoteMatches(quote({ validUntil: NOW + 1 }), CHAIN, USDC, USDC_VALUE, NOW)).not.toThrow();
  });

  it('checks a native fee against the same USD limit', () => {
    // 0.05 USD at 2,000 USD for each coin is 25,000 gwei.
    const atLimit = quote({ token: NATIVE, fee: 25_000_000_000_000n });
    const above = quote({ token: NATIVE, fee: 25_000_000_000_001n });
    expect(() => assertRelayQuoteMatches(atLimit, CHAIN, NATIVE, NATIVE_VALUE, NOW)).not.toThrow();
    expect(thrown(() => assertRelayQuoteMatches(above, CHAIN, NATIVE, NATIVE_VALUE, NOW))).toMatchObject({
      name: 'RelayRefusedError',
      reason: 'fee-not-accepted'
    });
  });

  it.each<[string, RelayQuote, Address, string]>([
    ['another chain', quote({ chainId: 1 }), USDC, 'the quote is for another chain'],
    [
      'another recipient',
      quote({ recipient: EXECUTOR }),
      USDC,
      'the fee recipient is not the configured fee recipient'
    ],
    ['another token', quote({ token: NATIVE }), USDC, 'the quote is for another fee token']
  ])('refuses a quote for %s as a mismatch', (_name, value, token, message) => {
    const error = thrown(() => assertRelayQuoteMatches(value, CHAIN, token, USDC_VALUE, NOW));
    expect(error).toBeInstanceOf(RelayMismatchError);
    expect(error).toMatchObject({ message: `relay: ${message}` });
  });

  it('accepts only a quote that pays the executor on a chain without a configured fee recipient', () => {
    const chain = { ...CHAIN, feeRecipient: undefined };
    expect(() => assertRelayQuoteMatches(quote({ recipient: EXECUTOR }), chain, USDC, USDC_VALUE, NOW)).not.toThrow();
    expect(() => assertRelayQuoteMatches(quote(), chain, USDC, USDC_VALUE, NOW)).toThrow(
      'the fee recipient is not the configured fee recipient'
    );
  });

  it.each<[string, RelayQuote, string]>([
    ['a fee above the limit', quote({ fee: 50_001n }), 'fee-not-accepted'],
    ['a fee of 0', quote({ fee: 0n }), 'fee-not-accepted'],
    ['a quote whose validUntil is now', quote({ validUntil: NOW }), 'quote-expired'],
    ['a quote whose validUntil is past', quote({ validUntil: NOW - 1 }), 'quote-expired']
  ])('refuses %s', (_name, value, reason) => {
    const error = thrown(() => assertRelayQuoteMatches(value, CHAIN, USDC, USDC_VALUE, NOW));
    expect(error).toBeInstanceOf(RelayRefusedError);
    expect(error).toMatchObject({ reason });
  });

  it('refuses a fee token that is not an address with a TypeError', () => {
    expect(() => assertRelayQuoteMatches(quote(), CHAIN, '0x12', USDC_VALUE, NOW)).toThrow(TypeError);
  });

  it('uses an explicit maxFeeMicroUsd override in place of the chain limit', () => {
    expect(() =>
      assertRelayQuoteMatches(quote({ fee: 500_000n }), CHAIN, USDC, USDC_VALUE, NOW, 500_000n)
    ).not.toThrow();
    expect(
      thrown(() => assertRelayQuoteMatches(quote({ fee: 500_001n }), CHAIN, USDC, USDC_VALUE, NOW, 500_000n))
    ).toMatchObject({ name: 'RelayRefusedError', reason: 'fee-not-accepted' });
    expect(
      thrown(() => assertRelayQuoteMatches(quote({ fee: 10_001n }), CHAIN, USDC, USDC_VALUE, NOW, 10_000n))
    ).toMatchObject({ name: 'RelayRefusedError', reason: 'fee-not-accepted' });
  });
});

describe('assertRelayEstimateMatches', () => {
  function estimate(overrides: Partial<RelayFeeEstimate> = {}): RelayFeeEstimate {
    return { chainId: 8453, token: USDC, recipient: FEE_RECIPIENT, fee: 1000n, gas: QUOTE_PROOF.gas, ...overrides };
  }

  it.each([
    ['below the limit', 1n],
    ['at the limit', 50_000n]
  ])('accepts a fee %s, for the asked token and the configured recipient in any case', (_name, fee) => {
    const value = estimate({ fee, recipient: upperHex(FEE_RECIPIENT) });
    expect(() => assertRelayEstimateMatches(value, CHAIN, upperHex(USDC), USDC_VALUE)).not.toThrow();
  });

  it('checks a native fee against the same USD limit', () => {
    const atLimit = estimate({ token: NATIVE, fee: 25_000_000_000_000n });
    const above = estimate({ token: NATIVE, fee: 25_000_000_000_001n });
    expect(() => assertRelayEstimateMatches(atLimit, CHAIN, NATIVE, NATIVE_VALUE)).not.toThrow();
    expect(thrown(() => assertRelayEstimateMatches(above, CHAIN, NATIVE, NATIVE_VALUE))).toMatchObject({
      name: 'RelayRefusedError',
      reason: 'fee-not-accepted'
    });
  });

  it.each<[string, RelayFeeEstimate, Address, string]>([
    ['another chain', estimate({ chainId: 1 }), USDC, 'the estimate is for another chain'],
    [
      'another recipient',
      estimate({ recipient: EXECUTOR }),
      USDC,
      'the fee recipient is not the configured fee recipient'
    ],
    ['another token', estimate({ token: NATIVE }), USDC, 'the estimate is for another fee token']
  ])('refuses an estimate for %s as a mismatch', (_name, value, token, message) => {
    const error = thrown(() => assertRelayEstimateMatches(value, CHAIN, token, USDC_VALUE));
    expect(error).toBeInstanceOf(RelayMismatchError);
    expect(error).toMatchObject({ message: `relay: ${message}` });
  });

  it('accepts only an estimate that pays the executor on a chain without a configured fee recipient', () => {
    const chain = { ...CHAIN, feeRecipient: undefined };
    expect(() => assertRelayEstimateMatches(estimate({ recipient: EXECUTOR }), chain, USDC, USDC_VALUE)).not.toThrow();
    expect(() => assertRelayEstimateMatches(estimate(), chain, USDC, USDC_VALUE)).toThrow(RelayMismatchError);
  });

  it.each<[string, RelayFeeEstimate]>([
    ['a fee above the limit', estimate({ fee: 50_001n })],
    ['a fee of 0', estimate({ fee: 0n })]
  ])('refuses %s', (_name, value) => {
    const error = thrown(() => assertRelayEstimateMatches(value, CHAIN, USDC, USDC_VALUE));
    expect(error).toBeInstanceOf(RelayRefusedError);
    expect(error).toMatchObject({ reason: 'fee-not-accepted' });
  });

  it('refuses a fee token that is not an address with a TypeError', () => {
    expect(() => assertRelayEstimateMatches(estimate(), CHAIN, '0x12', USDC_VALUE)).toThrow(TypeError);
  });

  it('uses an explicit maxFeeMicroUsd override in place of the chain limit', () => {
    expect(() =>
      assertRelayEstimateMatches(estimate({ fee: 500_000n }), CHAIN, USDC, USDC_VALUE, 500_000n)
    ).not.toThrow();
    expect(
      thrown(() => assertRelayEstimateMatches(estimate({ fee: 500_001n }), CHAIN, USDC, USDC_VALUE, 500_000n))
    ).toMatchObject({ name: 'RelayRefusedError', reason: 'fee-not-accepted' });
    expect(
      thrown(() => assertRelayEstimateMatches(estimate({ fee: 10_001n }), CHAIN, USDC, USDC_VALUE, 10_000n))
    ).toMatchObject({ name: 'RelayRefusedError', reason: 'fee-not-accepted' });
  });
});

describe('assertRelayTakesFeeToken', () => {
  it('accepts a token of the account, in any case', () => {
    expect(() => assertRelayTakesFeeToken(deduct(), upperHex(USDC))).not.toThrow();
    expect(() => assertRelayTakesFeeToken(deduct(), NATIVE)).not.toThrow();
  });

  it('refuses a token that the account does not name', () => {
    expect(thrown(() => assertRelayTakesFeeToken(deduct([NATIVE]), USDC))).toMatchObject({
      name: 'RelayRefusedError',
      reason: 'no-fee'
    });
  });
});

describe('relayFeeMicroUsd', () => {
  it.each<[string, bigint, RelayFeeTokenValue, bigint]>([
    ['one USDC', 1_000_000n, USDC_VALUE, 1_000_000n],
    ['one base unit of USDC', 1n, USDC_VALUE, 1n],
    ['a fee of 0', 0n, USDC_VALUE, 0n],
    ['25,000 gwei of a coin at 2,000 USD', 25_000_000_000_000n, NATIVE_VALUE, 50_000n],
    ['a value below one micro-dollar, rounded up', 1n, NATIVE_VALUE, 1n],
    ['a token at 0.999 USD, rounded up', 50_001n, { decimals: 6, priceMicroUsd: 999_000n }, 49_951n],
    ['a token with no decimals', 2n, { decimals: 0, priceMicroUsd: 30_000n }, 60_000n]
  ])('values %s', (_name, amount, tokenValue, micro) => {
    expect(relayFeeMicroUsd(amount, tokenValue)).toBe(micro);
  });

  it.each<[string, bigint, RelayFeeTokenValue]>([
    ['a negative amount', -1n, USDC_VALUE],
    ['negative decimals', 1n, { decimals: -1, priceMicroUsd: 1n }],
    ['decimals that are not an integer', 1n, { decimals: 6.5, priceMicroUsd: 1n }],
    ['decimals above 36', 1n, { decimals: 37, priceMicroUsd: 1n }],
    ['a price of 0', 1n, { decimals: 6, priceMicroUsd: 0n }],
    ['a negative price', 1n, { decimals: 6, priceMicroUsd: -1n }]
  ])('refuses %s with a TypeError', (_name, amount, tokenValue) => {
    expect(() => relayFeeMicroUsd(amount, tokenValue)).toThrow(TypeError);
  });
});

describe('relayMaxFeeUnits', () => {
  it.each<[string, number, RelayFeeTokenValue, bigint]>([
    ['USDC at 1 USD on an L2', 50_000, USDC_VALUE, 50_000n],
    ['USDC at 1 USD on an L1', 500_000, USDC_VALUE, 500_000n],
    ['a coin at 2,000 USD', 50_000, NATIVE_VALUE, 25_000_000_000_000n],
    ['a token at 0.999 USD, rounded down', 50_000, { decimals: 6, priceMicroUsd: 999_000n }, 50_050n],
    ['a limit that buys less than one base unit', 50_000, { decimals: 0, priceMicroUsd: 60_000n }, 0n],
    ['a limit of 0', 0, USDC_VALUE, 0n]
  ])('gives the highest fee of one batch for %s', (_name, maxFeeMicroUsd, tokenValue, units) => {
    expect(relayMaxFeeUnits({ maxFeeMicroUsd }, tokenValue)).toBe(units);
  });

  it('gives a fee that the fee limit accepts, and one base unit more is above it', () => {
    const tokenValue: RelayFeeTokenValue = { decimals: 6, priceMicroUsd: 999_000n };
    const units = relayMaxFeeUnits(CHAIN, tokenValue);
    expect(() => assertFeeWithinCap(CHAIN, units, tokenValue)).not.toThrow();
    expect(() => assertFeeWithinCap(CHAIN, units + 1n, tokenValue)).toThrow(RelayRefusedError);
  });

  it.each<[string, number, RelayFeeTokenValue]>([
    ['negative decimals', 50_000, { decimals: -1, priceMicroUsd: 1n }],
    ['decimals that are not an integer', 50_000, { decimals: 6.5, priceMicroUsd: 1n }],
    ['decimals above 36', 50_000, { decimals: 37, priceMicroUsd: 1n }],
    ['a price of 0', 50_000, { decimals: 6, priceMicroUsd: 0n }],
    ['a negative price', 50_000, { decimals: 6, priceMicroUsd: -1n }],
    ['a negative limit', -1, USDC_VALUE],
    ['a limit that is not an integer', 0.5, USDC_VALUE]
  ])('refuses %s with a TypeError', (_name, maxFeeMicroUsd, tokenValue) => {
    expect(() => relayMaxFeeUnits({ maxFeeMicroUsd }, tokenValue)).toThrow(TypeError);
  });
});

describe('assertFeeWithinCap and relayFeeToken', () => {
  it('checks the USD value of the fee against the fee limit of the chain', () => {
    expect(() => assertFeeWithinCap(CHAIN, 50_000n, USDC_VALUE)).not.toThrow();
    expect(() => assertFeeWithinCap(CHAIN, 50_001n, USDC_VALUE)).toThrow(RelayRefusedError);
    // The limit of an L1 chain takes a higher fee, and a higher price takes a lower one.
    expect(() => assertFeeWithinCap({ ...CHAIN, maxFeeMicroUsd: 500_000 }, 500_000n, USDC_VALUE)).not.toThrow();
    expect(() => assertFeeWithinCap(CHAIN, 50_000n, { decimals: 6, priceMicroUsd: 1_000_001n })).toThrow(
      RelayRefusedError
    );
  });

  it('refuses a fee of 0', () => {
    expect(thrown(() => assertFeeWithinCap(CHAIN, 0n, USDC_VALUE))).toMatchObject({ reason: 'fee-not-accepted' });
  });

  it('honors an explicit maxFeeMicroUsd override and supports minimal chain cap objects', () => {
    expect(() => assertFeeWithinCap({ maxFeeMicroUsd: 50_000 }, 500_000n, USDC_VALUE, 500_000n)).not.toThrow();
    expect(thrown(() => assertFeeWithinCap({ maxFeeMicroUsd: 50_000 }, 500_001n, USDC_VALUE, 500_000n))).toMatchObject({
      reason: 'fee-not-accepted'
    });
    expect(thrown(() => assertFeeWithinCap(CHAIN, 10_001n, USDC_VALUE, 10_000n))).toMatchObject({
      reason: 'fee-not-accepted'
    });
    expect(() => assertShieldFeeWithinCap(SHIELD_MAX_FEE_MICRO_USD, USDC_VALUE)).not.toThrow();
    expect(thrown(() => assertShieldFeeWithinCap(SHIELD_MAX_FEE_MICRO_USD + 1n, USDC_VALUE))).toMatchObject({
      reason: 'fee-not-accepted'
    });
    expect(thrown(() => assertShieldFeeWithinCap(0n, USDC_VALUE))).toMatchObject({ reason: 'fee-not-accepted' });
  });

  it('gives the token in lower case and refuses a value that is not an address', () => {
    expect(relayFeeToken(upperHex(USDC))).toBe(USDC);
    expect(() => relayFeeToken('0x12')).toThrow(TypeError);
  });
});

describe('assertRelayJobMatches', () => {
  const job: RelayJob = { id: JOB_ID, state: 'pending', txHash: TX_HASH };

  it('accepts the expected id in any case', () => {
    expect(() => assertRelayJobMatches(job, upperHex(JOB_ID))).not.toThrow();
  });

  it('refuses another id', () => {
    expect(() => assertRelayJobMatches({ ...job, id: TX_HASH }, JOB_ID)).toThrow(RelayMismatchError);
  });
});
