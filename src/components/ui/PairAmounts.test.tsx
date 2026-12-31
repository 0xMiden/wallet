import React from 'react';

import { render, screen } from '@testing-library/react';

import { PairAmounts } from './PairAmounts';

describe('PairAmounts', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('allows overflowing single amounts to wrap after scaling to MIN_SCALE instead of clipping', () => {
    jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
    jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(600);

    render(<PairAmounts from="123456789012345678901234567890 VERYLONGTOKEN" />);
    const amount = screen.getByText('123456789012345678901234567890 VERYLONGTOKEN');
    const line = amount.parentElement;

    expect(line).not.toBeNull();
    expect(line?.style.fontSize).toBe('0.6em');
    expect(line?.style.flexWrap).toBe('wrap');
    expect(line?.style.maxWidth).toBe('100%');
    expect(line?.style.whiteSpace).toBe('normal');
    expect(line?.style.overflowWrap).toBe('anywhere');
  });

  it('keeps amounts that fit on one line without forcing wrap', () => {
    jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
    jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(120);

    render(<PairAmounts from="10 USDC" to="5 MDN" />);
    const line = screen.getByText('10 USDC').parentElement;

    expect(line?.style.flexWrap).toBe('');
    expect(line?.style.whiteSpace).toBe('');
    expect(line?.style.fontSize).toBe('');
  });
});
