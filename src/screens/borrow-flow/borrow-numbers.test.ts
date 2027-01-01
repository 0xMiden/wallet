import { largestSaleWei, START_LTV_BPS } from 'lib/borrow/math';
import type { BorrowFeeLine } from 'lib/borrow/quote';

import {
  actionLimits,
  closesLoan,
  halfOf,
  positionAfter,
  quotedAmount,
  suggestedAmount,
  typedPart
} from './action-form';
import { firstSide } from './earn-side';
import { ethOfLoan, liveLoans, loanAlertOf, loanFacts } from './loan-facts';
import { isUnlocking, operationSteps } from './operation-steps';
import { loanActionKindOf } from './paths';
import { networkMaximum, problemText } from './quote-facts';
import {
  dangerPosition,
  ETH,
  TEST_ACCOUNT,
  testLoan,
  testOperation,
  testPosition,
  testState,
  testView,
  USDC
} from './testing';
import { ltvOfLock, offerNumbers, unitsOfText } from './useOffer';

jest.mock('lib/borrow/hooks', () => ({}));
jest.mock('lib/borrow/quote', () => ({ BorrowQuoteError: class extends Error {} }));
jest.mock('lib/miden/front', () => ({}));
jest.mock('./useBorrowFunds', () => ({}));
jest.mock('./useBorrowMarket', () => ({}));

const state = testState();
const funds = { ethWei: 2n * ETH, usdcUnits: 2000n * USDC };
const MICRO = 10n ** 12n;

describe('the limits of an action', () => {
  it('sells no more than one sale can take when the loan is in danger', () => {
    const position = dangerPosition();
    const limits = actionLimits('sell', position, state, funds);
    const once = largestSaleWei(position, state);
    expect(limits.partOnly).toBe(true);
    expect(limits.endsLoan).toBe(false);
    expect(limits.most).toBe(once - (once % MICRO));
    // One sale is far less than the ETH, and no amount of it closes the loan.
    expect(limits.most).toBeLessThan(ETH / 5n);
    expect(closesLoan('sell', limits.most, limits, position, state)).toBe(false);
    limits.rescues.forEach(({ amount }) => expect(amount).toBeLessThan(limits.most));
    // The page opens with an amount that Aave permits.
    expect(suggestedAmount(limits, 'act')).toBe(limits.most);
  });

  it('lets one sale close a loan with much room', () => {
    const position = testPosition();
    const limits = actionLimits('sell', position, state, funds);
    expect(limits).toMatchObject({ partOnly: false, endsLoan: true, rescues: [] });
    expect(closesLoan('sell', limits.most, limits, position, state)).toBe(true);
    expect(closesLoan('sell', limits.most / 2n, limits, position, state)).toBe(false);
    expect(suggestedAmount(limits, 'calm')).toBeUndefined();
  });

  it('follows a smaller limit that a quote named, and ignores a larger one', () => {
    const position = testPosition();
    const named = actionLimits('sell', position, state, funds, ETH / 10n);
    expect(named).toMatchObject({ most: ETH / 10n, partOnly: true, endsLoan: false });
    const larger = actionLimits('sell', dangerPosition(), state, funds, ETH);
    expect(larger.most).toBe(actionLimits('sell', dangerPosition(), state, funds).most);
  });

  it('repays all only with enough USDC', () => {
    const position = testPosition();
    expect(actionLimits('repay', position, state, funds)).toMatchObject({
      most: 500n * USDC,
      endsLoan: true,
      short: false
    });
    const short = actionLimits('repay', position, state, { ...funds, usdcUnits: 100n * USDC });
    expect(short).toMatchObject({ endsLoan: false, short: true });
    expect(short.most).toBeLessThan(100n * USDC);
  });

  it('takes out all ETH only without a debt', () => {
    expect(actionLimits('take', testPosition(), state, funds).endsLoan).toBe(false);
    const free = testPosition({ debtUnits: 0n });
    const limits = actionLimits('take', free, state, funds);
    expect(limits).toMatchObject({ most: ETH, endsLoan: true });
    expect(quotedAmount('take', ETH + 1n, free)).toBe(ETH);
  });

  it('cuts amounts to what the field can show', () => {
    expect(halfOf(ETH / 3n, 'sell') % MICRO).toBe(0n);
    expect(typedPart('sell', MICRO + 1n)).toBe(MICRO);
    expect(positionAfter('repay', USDC, true, testPosition(), state)).toMatchObject({
      collateralWei: 0n,
      debtUnits: 0n
    });
  });
});

describe('the offer of a new loan', () => {
  const offer = (change: Partial<Parameters<typeof offerNumbers>[0]> = {}) =>
    offerNumbers({ state, ethWei: ETH, routeWei: undefined, amount: 300n * USDC, ltvBps: START_LTV_BPS, ...change });

  it('locks more ETH for a safer choice, and never less than the loan needs', () => {
    const numbers = offer();
    expect(numbers).toMatchObject({ tooMuch: false, limitedBy: 'eth', ltvBps: START_LTV_BPS });
    expect(numbers.lockWei).toBeGreaterThan(numbers.leastWei);
    expect(ltvOfLock(numbers.mostWei, numbers)).toBeLessThan(START_LTV_BPS);
  });

  it('names what stops a larger loan', () => {
    expect(offer({ amount: 5000n * USDC })).toMatchObject({ tooMuch: true, limitedBy: 'eth' });
    expect(offer({ routeWei: ETH / 100n })).toMatchObject({ tooMuch: true, limitedBy: 'route' });
    expect(offer({ state: testState({ availableUsdc: 10n * USDC }) })).toMatchObject({
      tooMuch: true,
      limitedBy: 'pool',
      largest: 10n * USDC
    });
  });

  it('reads the text of the field', () => {
    expect(unitsOfText('', 6)).toBe(0n);
    expect(unitsOfText('12.5', 6)).toBe(12_500_000n);
  });
});

describe('the facts of a loan', () => {
  it('keeps the last known position before the first read', () => {
    const view = testView(
      { lastKnown: { collateralWei: ETH.toString(), debtUnits: '7000000', at: 5 } },
      { position: null, state: null }
    );
    expect(loanFacts(view)).toMatchObject({ position: { debtUnits: 7_000_000n }, risk: undefined, free: false });
  });

  it('adds the ETH that waits on its way back', () => {
    const facts = loanFacts(testView({}, { lockedWei: ETH, position: testPosition({ idleEthWei: 5n }) }));
    expect(ethOfLoan(facts)).toBe(2n * ETH + 5n);
  });

  it('lets a new change start while only the USDC still travels', () => {
    const blockedBy = (change: Parameters<typeof testOperation>[0]) =>
      loanFacts(testView({ operation: testOperation(change) })).blocked;
    expect(blockedBy({ kind: 'open', step: 'deliver' })).toBe(false);
    expect(blockedBy({ kind: 'more', step: 'execute' })).toBe(true);
    expect(blockedBy({ kind: 'take', step: 'deliver' })).toBe(true);
    expect(blockedBy({ kind: 'repay', status: 'done' })).toBe(false);
  });

  it('warns about danger and a sale, and not about a loan that the user paid', () => {
    const alertOf = (view: ReturnType<typeof testView>) => loanAlertOf(loanFacts(view));
    const sale = { ethWei: '1', paidUnits: '1', at: 1, seen: false };
    expect(alertOf(testView())).toBeUndefined();
    expect(alertOf(testView({}, { position: dangerPosition() }))).toBe('near');
    expect(alertOf(testView({ phase: 'ended', sale }))).toBe('ended');
    expect(alertOf(testView({ phase: 'ended' }))).toBeUndefined();
  });

  it('puts the loan that needs the user first and leaves out a closed one', () => {
    const ids = liveLoans([
      testView({ id: 'new', createdAt: 9 }),
      testView({ id: 'closed', phase: 'closed' }),
      testView({ id: 'danger', createdAt: 1 }, { position: dangerPosition() })
    ]).map(({ loan }) => loan.id);
    expect(ids).toEqual(['danger', 'new']);
  });
});

describe('the first side of the Earn tab', () => {
  const facts = (view = testView()) => [loanFacts(view)];
  const danger = facts(testView({}, { position: dangerPosition() }));
  it.each([
    { when: 'nothing in Earn and no loan', loans: [], canOpen: true, empty: true, paused: false, side: 'earn' },
    { when: 'only a loan', loans: facts(), canOpen: true, empty: true, paused: false, side: 'borrow' },
    { when: 'both', loans: facts(), canOpen: true, empty: false, paused: false, side: 'earn' },
    { when: 'both, one in danger', loans: danger, canOpen: true, empty: false, paused: false, side: 'borrow' },
    { when: 'Earn is paused and empty', loans: [], canOpen: true, empty: true, paused: true, side: 'borrow' },
    { when: 'nothing is open', loans: [], canOpen: false, empty: true, paused: true, side: 'earn' }
  ])('$when: $side', ({ loans, canOpen, empty, paused, side }) => {
    expect(firstSide(loans, canOpen, { empty, paused })).toBe(side);
  });
});

describe('the steps of an operation', () => {
  it('lists the way out and the way back', () => {
    expect(operationSteps(testOperation({ kind: 'open', step: 'execute' }))).toEqual({
      keys: ['borrowOpeningStepSend', 'borrowOpeningStepLoan', 'borrowOpeningStepReturn'],
      step: 1,
      oneWay: false
    });
    expect(operationSteps(testOperation({ kind: 'return', step: 'deliver', usdcUnits: '5' }))).toEqual({
      keys: ['borrowOpeningStepReturn'],
      step: 0,
      oneWay: true
    });
  });

  it('adds the wait, and keeps it in the list while the return runs again', () => {
    const waits = testOperation({ kind: 'take', step: 'unlock' });
    expect(isUnlocking(waits)).toBe(true);
    expect(operationSteps(waits)).toMatchObject({ step: 1 });
    expect(operationSteps(waits).keys).toEqual([
      'borrowClosingStepTake',
      'borrowStepUnlock',
      'borrowClosingStepReturn'
    ]);
    const again = operationSteps({ ...waits, step: 'return', unlockAt: 5 });
    expect(again).toMatchObject({ step: 2 });
    expect(again.keys).toHaveLength(3);
  });
});

describe('the texts of a quote', () => {
  it('adds the maximum of each network line and nothing else', () => {
    const fees: BorrowFeeLine[] = [
      { kind: 'network', token: 'ETH', units: 1n, microUsd: 30_000n },
      { kind: 'trip-out', token: 'ETH', units: 1n, microUsd: 9n },
      { kind: 'network', token: 'ETH', units: 1n, microUsd: 20_000n }
    ];
    expect(networkMaximum({ fees })).toBe(50_000n);
  });

  it('names the fee that is too high', () => {
    const [key, values] = problemText({ code: 'fee-too-high', feeMicroUsd: 4_200_000n }, 'Ethereum');
    expect(key).toBe('borrowQuoteFeeHigh');
    expect(values).toEqual({ chain: 'Ethereum', fee: '$4.20' });
  });

  it('knows the action of a path', () => {
    expect(loanActionKindOf('sell')).toBe('sell');
    expect(loanActionKindOf('open')).toBeUndefined();
    expect(testLoan().accountId).toBe(TEST_ACCOUNT);
  });
});
