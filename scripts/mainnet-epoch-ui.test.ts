/** @jest-environment node */
import { epochCheckpointFixture, epochForwardRequestAuthorityFixture } from './helpers/mainnet-epoch-fixture';
import { planEpochRoundTrip, validateEpochForwardWalletQuote } from '../playwright/e2e/helpers/mainnet-epoch-ui';

const candidate = () => ({ ...epochCheckpointFixture(), forwardMinimum: '1001000' });

it('budgets quote losses and native/shared-principal fees once, not the transferred principal', () => {
  const plan = planEpochRoundTrip(candidate(), 1_000_501n);
  expect(plan?.worstCaseCostUsdMicros).toBe(12_501n);
  expect(plan?.nativeFeesUsdMicros).toBe(3_000n);
});
it('refuses a route that fits $2 alone but exceeds the shared remaining allowance', () => {
  expect(() => planEpochRoundTrip({ ...candidate(), lossBudgetUsdMicros: '12500' }, 1_000_501n)).toThrow();
});
it.each([0n, 1_001_001n])('never funds an invalid or oversized reverse input %s', amount => {
  expect(() => planEpochRoundTrip(candidate(), amount)).toThrow();
});
it('does not treat an unconfirmed forward credit as available reverse principal', () => {
  expect(() => planEpochRoundTrip({ ...epochCheckpointFixture(), forwardReceived: '1001000' }, 1_000_501n)).toThrow();
});
it('uses settled receipt proceeds without charging already-paid fees a second time', () => {
  const hash = `0x${'a'.repeat(64)}`;
  const plan = planEpochRoundTrip(
    {
      ...epochCheckpointFixture(),
      phase: 'forward-settled',
      forwardNoteId: hash,
      forwardMidenTxId: hash,
      forwardAuthority: {
        minimumOutput: '1000001',
        bindingHash: hash,
        reclaimHeight: 7200,
        mandateReclaimHeight: 2200
      },
      forwardRequestAuthority: epochForwardRequestAuthorityFixture(hash, epochCheckpointFixture().createdAt),
      forwardEvmTxHash: hash,
      forwardReceived: '1001000',
      paidMidenFees: '266'
    },
    1_000_501n
  );
  expect(plan?.worstCaseCostUsdMicros).toBe(12_501n);
});
it('reserves gas from the same Miden balance as principal', () => {
  const state = candidate();
  expect(() =>
    planEpochRoundTrip({ ...state, native: { ...state.native, balance: state.principal } }, 1_000_501n)
  ).toThrow();
});
it('requires existing EVM gas rather than silently funding the signer', () => {
  const state = candidate();
  expect(() => planEpochRoundTrip({ ...state, evm: { ...state.evm, nativeBalance: '0' } }, 1_000_501n)).toThrow();
});
it('does not use a profitable quote to enlarge the shared loss allowance', () => {
  expect(() =>
    planEpochRoundTrip(
      { ...candidate(), forwardMinimum: '1020000', reverseMinimum: '1020000', lossBudgetUsdMicros: '2000' },
      1_000_501n
    )
  ).toThrow();
});

describe('validateEpochForwardWalletQuote', () => {
  const validExchange = (overrides: Partial<Parameters<typeof validateEpochForwardWalletQuote>[0]> = {}) => ({
    ok: true,
    status: 200,
    requestBody: { compact: { mandate: { tokenInAmount: '1000000' } } },
    body: { success: true, tokenOut: '995000' },
    ...overrides
  });

  it('accepts a live quote whose request compact.mandate.tokenInAmount matches principal without echoed tokenIn', () => {
    expect(validateEpochForwardWalletQuote(validExchange(), 1_000_000n, 995_000n)).toBe(995_000n);
  });

  it('accepts an empty echoed tokenIn and a matching non-empty tokenIn', () => {
    expect(
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '', tokenOut: '995000' } }),
        1_000_000n,
        995_000n
      )
    ).toBe(995_000n);
    expect(
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '1.0', tokenOut: '996000' } }),
        1_000_000n,
        995_000n
      )
    ).toBe(996_000n);
  });

  it('rejects missing or mismatched compact.mandate.tokenInAmount', () => {
    expect(() => validateEpochForwardWalletQuote(validExchange({ requestBody: null }), 1_000_000n, 995_000n)).toThrow(
      /compact\.mandate\.tokenInAmount/
    );
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ requestBody: { compact: { mandate: { tokenInAmount: '999999' } } } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/compact\.mandate\.tokenInAmount/);
  });

  it('rejects mismatched non-empty echoed tokenIn, HTTP 500, HTTP 200 success=false, unusable tokenOut, and tokenOut below forwardMinOut', () => {
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '999999', tokenOut: '995000' } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/tokenIn 999999/);
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ ok: false, status: 500, body: { tokenOut: '995000' } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/status=500/);
    for (const success of [false, undefined, null, 0, 'false']) {
      expect(() =>
        validateEpochForwardWalletQuote(
          validExchange({ ok: true, status: 200, body: { success, tokenOut: '995000' } }),
          1_000_000n,
          995_000n
        )
      ).toThrow(new RegExp(`success=${String(success)}`));
    }
    for (const tokenOut of [undefined, 'abc', '0']) {
      expect(() =>
        validateEpochForwardWalletQuote(validExchange({ body: { success: true, tokenOut } }), 1_000_000n, 995_000n)
      ).toThrow(/tokenOut is unusable/);
    }
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenOut: '994999' } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/fell below capped preflight quote 995000/);
  });

  it('falls back to path[0] when top-level tokenIn or tokenOut is absent or blank', () => {
    const makePath = (tokenIn: string, tokenOut: string) => [
      [
        [[{ name: 'Miden' }], [{ name: 'USDCX', token: { amount: tokenIn, decimals: 6 } }], [{ name: 'calldata' }]],
        [[{ name: 'Arbitrum' }], [{ name: 'USDC', token: { amount: tokenOut, decimals: 6 } }], [{ name: 'calldata' }]]
      ]
    ];

    expect(
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, path: makePath('1000000', '996000') } }),
        1_000_000n,
        995_000n
      )
    ).toBe(996_000n);
    expect(
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '', tokenOut: '  ', path: makePath('1000000', '997000') } }),
        1_000_000n,
        995_000n
      )
    ).toBe(997_000n);
    expect(
      validateEpochForwardWalletQuote(
        validExchange({
          body: { success: true, tokenIn: '1000000', tokenOut: '998000', path: makePath('999999', '1') }
        }),
        1_000_000n,
        995_000n
      )
    ).toBe(998_000n);
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '', path: makePath('999999', '996000') } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/tokenIn 999999/);
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, path: makePath('1000000', '994000') } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/fell below capped preflight quote 995000/);
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '1000000', path: makePath('999999', '996000') } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/path\[0\]\.tokenIn 999999 did not match principal 1000000/);
    expect(() =>
      validateEpochForwardWalletQuote(validExchange({ body: { success: true, path: [[[]]] } }), 1_000_000n, 995_000n)
    ).toThrow(/tokenOut is unusable/);
  });

  it('rejects array or non-object request envelopes', () => {
    const validMandate = { tokenInAmount: '1000000' };
    for (const requestBody of [
      Object.assign([], { compact: { mandate: validMandate } }),
      'bad',
      { compact: Object.assign([], { mandate: validMandate }) },
      { compact: { mandate: Object.assign([], validMandate) } }
    ]) {
      expect(() => validateEpochForwardWalletQuote(validExchange({ requestBody }), 1_000_000n, 995_000n)).toThrow(
        /compact\.mandate\.tokenInAmount/
      );
    }
  });
});
