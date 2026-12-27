import React, { useRef } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import type { SwipeBackHandoff } from 'app/layouts/swipe-back-handoff';
import { flyCarried, snapshotCarried } from 'components/flow/carry';

import { receiptOpenedFromRow, skipReceiptReturn, useReceiptArrival, useReceiptRows } from './receipt-flight';

const mockEnv: { mobile: boolean; reduce: boolean; handoff: SwipeBackHandoff | null } = {
  mobile: true,
  reduce: false,
  handoff: null
};
jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isMobile: () => mockEnv.mobile }));
jest.mock('app/layouts/swipe-back-handoff', () => ({ peekSwipeBackHandoff: () => mockEnv.handoff }));
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockEnv.reduce
}));
// The flight itself has its own suite: this one is about when one leaves, and from where to where.
jest.mock('components/flow/carry', () => ({
  flyCarried: jest.fn(),
  snapshotCarried: jest.fn((root: HTMLElement) => [{ name: root.dataset.testid }])
}));

const fly = jest.mocked(flyCarried);
const from = (testId: string) => [{ name: testId }];

const List = () => {
  const ref = useRef<HTMLDivElement>(null);
  const open = useReceiptRows(ref);
  return (
    <div ref={ref}>
      <button data-testid="row" data-entry-key="tx-1-key" onClick={event => open('tx-1', event.currentTarget)} />
    </div>
  );
};

const Receipt = ({ txId, ready }: { txId: string; ready: boolean }) => {
  const ref = useRef<HTMLDivElement>(null);
  useReceiptArrival(ref, txId, ready);
  return <div ref={ref} data-testid="receipt" />;
};

const app = (receipt?: { txId: string; ready: boolean }) => (
  <>
    <PageActiveContext.Provider value={!receipt}>
      <List />
    </PageActiveContext.Provider>
    {receipt && <Receipt {...receipt} />}
  </>
);

beforeEach(() => {
  fly.mockClear();
  jest.mocked(snapshotCarried).mockClear();
  mockEnv.mobile = true;
  mockEnv.reduce = false;
  mockEnv.handoff = null;
});
afterEach(() => jest.restoreAllMocks());

it("flies the row's values into the page once its hero is drawn, and home again on Back", () => {
  const { rerender } = render(app());
  fireEvent.click(screen.getByTestId('row'));
  expect(receiptOpenedFromRow('tx-1')).toBe(true);

  // The transaction is still being read: there is nothing to land on yet.
  rerender(app({ txId: 'tx-1', ready: false }));
  expect(fly).not.toHaveBeenCalled();

  rerender(app({ txId: 'tx-1', ready: true }));
  const receipt = screen.getByTestId('receipt');
  expect(fly).toHaveBeenCalledTimes(1);
  expect(fly).toHaveBeenLastCalledWith(from('row'), receipt);

  rerender(
    <>
      <PageActiveContext.Provider value>
        <List />
      </PageActiveContext.Provider>
      <Receipt txId="tx-1" ready />
    </>
  );
  expect(fly).toHaveBeenCalledTimes(2);
  expect(fly).toHaveBeenLastCalledWith(from('receipt'), screen.getByTestId('row'));

  rerender(app());
  expect(receiptOpenedFromRow('tx-1')).toBe(false);
});

it('only shows the list again after a close that skips the flight home', () => {
  const { rerender } = render(app());
  fireEvent.click(screen.getByTestId('row'));
  rerender(app({ txId: 'tx-1', ready: true }));
  fly.mockClear();
  skipReceiptReturn();
  rerender(
    <>
      <PageActiveContext.Provider value>
        <List />
      </PageActiveContext.Provider>
      <Receipt txId="tx-1" ready />
    </>
  );
  expect(fly).not.toHaveBeenCalled();
});

it('leaves a page opened any other way alone', () => {
  render(app({ txId: 'tx-2', ready: true }));
  expect(receiptOpenedFromRow('tx-2')).toBe(false);
  expect(fly).not.toHaveBeenCalled();
});

it('does not fly into a page that took too long to load', () => {
  const now = jest.spyOn(performance, 'now').mockReturnValue(0);
  const { rerender } = render(app());
  fireEvent.click(screen.getByTestId('row'));
  now.mockReturnValue(601);
  rerender(app({ txId: 'tx-1', ready: true }));
  expect(fly).not.toHaveBeenCalled();
});

it('does not fly back after a swipe has already moved the page away', () => {
  const { rerender } = render(app());
  fireEvent.click(screen.getByTestId('row'));
  rerender(app({ txId: 'tx-1', ready: true }));
  fly.mockClear();
  mockEnv.handoff = { leavingX: 200, leavingEndX: 390, coveredX: -40, dim: 0.1, duration: 0.2 };
  rerender(
    <>
      <PageActiveContext.Provider value>
        <List />
      </PageActiveContext.Provider>
      <Receipt txId="tx-1" ready />
    </>
  );
  expect(fly).not.toHaveBeenCalled();
});

it.each([
  ['under reduced motion', { reduce: true, mobile: true }],
  ['off mobile, where pages do not stack', { reduce: false, mobile: false }]
])('opens the page as before %s', (_name, env) => {
  Object.assign(mockEnv, env);
  render(app());
  fireEvent.click(screen.getByTestId('row'));
  expect(receiptOpenedFromRow('tx-1')).toBe(false);
});
