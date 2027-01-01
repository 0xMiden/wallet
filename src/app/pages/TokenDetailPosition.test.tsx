import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import type { TrackedPositionState } from 'lib/miden/front/use-tracked-position';
import type { TokenPriceInfo } from 'lib/prices';

import { signedPercent, TokenDetailPosition } from './TokenDetailPosition';

jest.mock('react-i18next', () => {
  const messages: Record<string, string> = jest.requireActual('../../../public/_locales/en/en.json');
  return {
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
        (messages[key] ?? key).replace(/\$(\w+)\$/g, (placeholder, name: string) => String(opts?.[name] ?? placeholder))
    })
  };
});
let mockTracked: TrackedPositionState | undefined;
const mockUseTrackedPosition = jest.fn((..._args: unknown[]) => mockTracked);
const mockProvenBadgeNetwork = jest.fn<string | undefined, []>(() => 'mainnet');
jest.mock('lib/miden-chain/effective-endpoints', () => ({ provenBadgeNetwork: () => mockProvenBadgeNetwork() }));
jest.mock('lib/miden/front/use-tracked-position', () => ({
  useTrackedPosition: (...args: unknown[]) => mockUseTrackedPosition(...args)
}));

/** The sentence behind the (i). */
const hint = () => {
  fireEvent.click(screen.getByTestId('token-detail-pnl-hint'));
  return screen.getByRole('tooltip');
};

const DOLLAR = 1_000_000n;
const market = (price: number): TokenPriceInfo => ({
  price,
  change24h: 0,
  percentageChange24h: 0,
  kind: 'market',
  observedAt: Date.now()
});
const show = (quote: TokenPriceInfo | undefined, held = 2n * DOLLAR) =>
  render(
    <TokenDetailPosition
      accountId="acct"
      network="mainnet"
      faucetId="faucet"
      held={held}
      decimals={6}
      quote={quote}
      cellsBefore={2}
    />
  );

beforeEach(() => {
  mockProvenBadgeNetwork.mockReturnValue('mainnet');
  mockTracked = { position: { quantity: 2n * DOLLAR, costMicro: 4n * DOLLAR }, trackingSince: 0 };
});

it('labels the tracked USD value at arrival and preserves the gain and tracking start', () => {
  show(market(2.5));
  expect(screen.getByTestId('token-detail-pnl-value')).toHaveTextContent('+$1.00 (+25.00%)');
  expect(screen.getByTestId('token-detail-pnl-value')).toHaveClass('text-positive-ink');
  expect(screen.getByTestId('token-detail-pnl-cost')).toHaveTextContent('$4.00');
  expect(screen.getByTestId('token-detail-pnl-average')).toHaveTextContent('$2.00');
  expect(mockUseTrackedPosition).toHaveBeenCalledWith('acct', 'mainnet', 'faucet', true);
  expect(screen.getByTestId('token-detail-pnl-cost')).toHaveTextContent('Value at arrival');
  expect(screen.getByTestId('token-detail-pnl-average')).toHaveTextContent('Average value at arrival');
  const since = hint();
  expect(since).toHaveTextContent(new Date(0).toLocaleDateString());
  expect(since).toHaveTextContent(/USD value when tokens arrived/i);
});

it('shows a loss in the negative tone', () => {
  show(market(1.5));
  expect(screen.getByTestId('token-detail-pnl-value')).toHaveTextContent('-$1.00 (-25.00%)');
  expect(screen.getByTestId('token-detail-pnl-value')).toHaveClass('text-negative-tint-ink');
});

it.each([
  { direction: 'above', held: 3n * DOLLAR },
  { direction: 'below', held: DOLLAR }
])('explains an unknown result when the balance is $direction the recorded quantity', ({ held }) => {
  show(market(2.5), held);
  const unknown = screen.getByTestId('token-detail-pnl-unknown');
  expect(unknown).toHaveTextContent('Not known');
  expect(screen.queryByTestId('token-detail-pnl')).toBeNull();
  const why = hint();
  expect(why).not.toHaveTextContent('There is no current price for this token.');
  expect(why).toHaveTextContent(
    "This balance may differ from this device's recorded activity, or a USD price at arrival may be missing."
  );
});

it('explains an unknown result when the recorded arrival has no USD price', () => {
  mockTracked = { position: { quantity: 2n * DOLLAR, costMicro: undefined }, trackingSince: undefined };
  show(market(2.5));
  expect(screen.getByTestId('token-detail-pnl-unknown')).toHaveTextContent('Not known');
  expect(screen.queryByTestId('token-detail-pnl')).toBeNull();
  const why = hint();
  expect(why).toHaveTextContent(/USD price at arrival/i);
  // Nothing was tracked, so no start date is claimed.
  expect(why).not.toHaveTextContent(/USD value when tokens arrived/i);
});

it('says why when there is no current price, and for a basket token', () => {
  const { unmount } = show({ ...market(2.5), observedAt: Date.now() - 11 * 60_000 });
  expect(hint()).toHaveTextContent('There is no current price for this token.');
  unmount();

  show({ ...market(2.5), kind: 'basket' });
  expect(hint()).toHaveTextContent('Not tracked for basket tokens.');
  expect(mockUseTrackedPosition).toHaveBeenLastCalledWith('acct', 'mainnet', 'faucet', false);
});

it('renders nothing while the records are read', () => {
  mockTracked = undefined;
  const { container } = show(market(2.5));
  expect(container).toBeEmptyDOMElement();
});

it('hides a market position when the effective mainnet is not proven', () => {
  mockProvenBadgeNetwork.mockReturnValue(undefined);
  const { container } = show(market(2.5));
  expect(container).toBeEmptyDOMElement();
  expect(mockUseTrackedPosition).toHaveBeenLastCalledWith('acct', 'mainnet', 'faucet', false);
});

it('hides the percent when nothing was paid', () => {
  mockTracked = { position: { quantity: 2n * DOLLAR, costMicro: 0n }, trackingSince: 0 };
  show(market(2.5));
  expect(screen.getByTestId('token-detail-pnl-value')).toHaveTextContent(/^\+\$5\.00$/);
});

it('formats hundredths of a percent with a sign', () => {
  expect(signedPercent(521n)).toBe('+5.21');
  expect(signedPercent(-7n)).toBe('-0.07');
  expect(signedPercent(0n)).toBe('0.00');
  expect(signedPercent(-12_345n)).toBe('-123.45');
});

it('gives profit and loss the whole row when it would sit alone in one', () => {
  const { unmount } = show(market(2.5));
  // Available, value, average, cost: the fifth box.
  expect(screen.getByTestId('token-detail-pnl')).toHaveClass('col-span-2');
  unmount();
  mockTracked = { position: { quantity: 2n * DOLLAR, costMicro: undefined }, trackingSince: undefined };
  show(market(2.5));
  expect(screen.getByTestId('token-detail-pnl-unknown')).toHaveClass('col-span-2');
});
