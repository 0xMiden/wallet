import type { IBorrowLink } from 'lib/borrow/types';

import { borrowEntryTitleKey, borrowRowAmount } from './borrowRow';

const borrow: IBorrowLink = { loanId: 'account:0', operationId: 'operation', kind: 'open' };
const display = { inLabel: 'ETH', outLabel: 'USDCx', outAmount: '100', status: 'pending' } as const;

describe('borrowEntryTitleKey', () => {
  it('names the trip by its direction and its route', () => {
    expect(borrowEntryTitleKey({ borrow, txType: 'bridged-send' })).toBe('borrowTripEthLocked');
    expect(borrowEntryTitleKey({ borrow, txType: 'bridged-receive', bridgeInProvider: 'usdcx' })).toBe(
      'borrowTripBorrowed'
    );
    expect(borrowEntryTitleKey({ borrow, txType: 'bridged-receive', bridgeInProvider: 'epoch' })).toBe(
      'borrowTripEthBack'
    );
  });

  it('gives nothing for a row that belongs to no loan', () => {
    expect(borrowEntryTitleKey({ txType: 'bridged-send' })).toBeUndefined();
  });
});

describe('borrowRowAmount', () => {
  it('shows what left Miden, or what comes back', () => {
    expect(borrowRowAmount({ txType: 'bridged-send', amount: '0.5' }, display)).toEqual({
      value: '-0.5 ETH',
      direction: 'negative'
    });
    expect(borrowRowAmount({ txType: 'bridged-receive' }, display)).toEqual({
      value: '+100 USDCx',
      direction: 'positive'
    });
  });

  it.each(['failed', 'expired'] as const)('gives no sign to a trip that is %s', status => {
    expect(borrowRowAmount({ txType: 'bridged-receive' }, { ...display, status })).toEqual({
      value: '100 USDCx',
      direction: 'neutral'
    });
  });

  it('gives nothing when the amount is not known', () => {
    expect(borrowRowAmount({ txType: 'bridged-send' }, display)).toBeUndefined();
    expect(borrowRowAmount({ txType: 'bridged-receive' }, { ...display, outAmount: undefined })).toBeUndefined();
  });
});
