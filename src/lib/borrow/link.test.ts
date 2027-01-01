import { borrowLinkOf, borrowLoanPath, borrowTripTitleKey } from './link';
import type { BorrowOperationKind } from './types';

const link = { loanId: 'account:0', operationId: 'operation', kind: 'open' };

describe('borrowLinkOf', () => {
  it.each(['bridged-send', 'bridged-receive'] as const)('reads the loan of a %s row', type => {
    expect(borrowLinkOf({ type, extraInputs: { provider: 'epoch', borrow: { ...link, other: 1 } } })).toEqual(link);
  });

  it.each([
    ['no extra inputs', undefined],
    ['no link', { provider: 'epoch' }],
    ['a link of another shape', { borrow: 'account:0' }],
    ['an empty loan id', { borrow: { ...link, loanId: '' } }],
    ['a loan id that is not text', { borrow: { ...link, loanId: 7 } }],
    ['no operation', { borrow: { loanId: link.loanId, kind: link.kind } }],
    ['an unknown kind', { borrow: { ...link, kind: 'liquidate' } }]
  ])('gives nothing for %s', (_label, extraInputs) => {
    expect(borrowLinkOf({ type: 'bridged-send', extraInputs })).toBeUndefined();
  });

  it('gives nothing for a row that is not a bridge row, or for no row', () => {
    expect(borrowLinkOf({ type: 'send', extraInputs: { borrow: link } })).toBeUndefined();
    expect(borrowLinkOf(undefined)).toBeUndefined();
  });
});

it('encodes the loan id in the path of its page', () => {
  expect(borrowLoanPath('mtst1abc_tag:3')).toBe('/earn/borrow/mtst1abc_tag%3A3');
});

describe('borrowTripTitleKey', () => {
  const out = (kind: BorrowOperationKind) => borrowTripTitleKey(kind, { incoming: false, provider: 'epoch' });
  const back = (kind: BorrowOperationKind, provider: string) => borrowTripTitleKey(kind, { incoming: true, provider });

  it('names what goes to a loan', () => {
    expect(out('open')).toBe('borrowTripEthLocked');
    expect(out('add')).toBe('borrowTripMoreEth');
    expect(out('repay')).toBe('borrowTripRepayment');
  });

  it('names what comes back from a loan', () => {
    expect(back('open', 'usdcx')).toBe('borrowTripBorrowed');
    expect(back('more', 'usdcx')).toBe('borrowTripBorrowed');
    expect(back('return', 'usdcx')).toBe('borrowTripUsdcBack');
    expect(back('take', 'epoch')).toBe('borrowTripEthBack');
    expect(back('repay', 'epoch')).toBe('borrowTripEthBack');
    expect(back('return', 'epoch')).toBe('borrowTripEthBack');
  });
});
