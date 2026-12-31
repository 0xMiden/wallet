import React from 'react';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { hapticSelection } from 'lib/mobile/haptics';

import { type DepositRouteOption, DepositRoutePicker, type DepositRoutePickerProps } from './DepositRoutePicker';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));
let mockBack: (() => boolean) | undefined;
jest.mock('lib/mobile/useMobileBackHandler', () => ({
  useMobileBackHandler: (handler: () => boolean) => {
    mockBack = handler;
  }
}));
jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId }: { faucetId: string | undefined }) => <span data-testid={`logo-${faucetId}`} />
}));

const row = (id: string, overrides: Partial<DepositRouteOption> = {}): DepositRouteOption => ({
  id,
  name: `Route ${id}`,
  arrivesIn: `${id} time`,
  selected: false,
  ...overrides
});
const ROUTES = [
  row('usdcx', { received: { amount: '19.78' }, selected: true }),
  row('epoch', { received: { amount: '19.5' } }),
  row('near', { unavailable: true, received: { amount: '1' } }),
  row('slow', { loading: true })
];

const props = (overrides: Partial<DepositRoutePickerProps> = {}): DepositRoutePickerProps => ({
  routes: ROUTES,
  routeName: 'Route usdcx',
  arrivesIn: 'usdcx time',
  receivedToken: { symbol: 'USDCx', logoFaucetId: 'usdcx-faucet' },
  onSelect: jest.fn(),
  fees: <p>fees</p>,
  total: <p>total</p>,
  children: <p>field</p>,
  ...overrides
});

const toggle = () => screen.getByTestId('deposit-route-change');
const ids = () =>
  within(screen.getByTestId('deposit-route-list'))
    .getAllByRole('radio')
    .map(option => option.getAttribute('data-testid'));

afterEach(() => {
  jest.useRealTimers();
  cleanup();
  jest.clearAllMocks();
});

describe('DepositRoutePicker', () => {
  it('is a plain row with one route', () => {
    render(<DepositRoutePicker {...props({ routes: [row('usdcx', { selected: true })] })} />);
    expect(screen.getByTestId('deposit-receipt-route')).toHaveTextContent('Route usdcx');
    expect(screen.getByTestId('deposit-receipt-arrival')).toHaveTextContent('usdcx time');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('opens one row for each route: its time, what arrives with the token logo, and what it cannot take', () => {
    render(<DepositRoutePicker {...props()} />);
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('deposit-route-list')).not.toBeInTheDocument();

    fireEvent.click(toggle());

    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    // The pill keeps the chosen route while the list is open.
    expect(toggle()).toHaveTextContent('Route usdcx');
    const chosen = screen.getByTestId('deposit-route-usdcx');
    expect(chosen).toHaveAttribute('aria-checked', 'true');
    expect(chosen).toHaveTextContent('19.78');
    expect(chosen).toHaveTextContent('usdcx time');
    expect(within(chosen).getByTestId('logo-usdcx-faucet')).toBeInTheDocument();

    const refused = screen.getByTestId('deposit-route-near');
    expect(refused).toBeDisabled();
    expect(refused).toHaveTextContent('depositFlowRouteUnavailable');
    expect(within(refused).queryByTestId('logo-usdcx-faucet')).not.toBeInTheDocument();
    expect(screen.getByTestId('deposit-route-slow')).toHaveTextContent('loading');
  });

  it('picks a route at once and closes', async () => {
    const onSelect = jest.fn();
    render(<DepositRoutePicker {...props({ onSelect })} />);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByTestId('deposit-route-epoch'));
    expect(onSelect).toHaveBeenCalledWith('epoch');
    expect(hapticSelection).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(toggle()).toHaveAttribute('aria-expanded', 'false'));
  });

  it('only closes when the chosen route is tapped again', async () => {
    const onSelect = jest.fn();
    render(<DepositRoutePicker {...props({ onSelect })} />);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByTestId('deposit-route-usdcx'));
    await waitFor(() => expect(toggle()).toHaveAttribute('aria-expanded', 'false'));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('keeps the order of the rows while it is open', () => {
    const { rerender } = render(<DepositRoutePicker {...props()} />);
    fireEvent.click(toggle());
    const opened = ids();
    rerender(<DepositRoutePicker {...props({ routes: [...ROUTES].reverse() })} />);
    expect(ids()).toEqual(opened);
  });

  it('sorts a newly arriving route to the end while the list is open', () => {
    const { rerender } = render(<DepositRoutePicker {...props()} />);
    fireEvent.click(toggle());
    const opened = ids();
    rerender(<DepositRoutePicker {...props({ routes: [row('late', { received: { amount: '19.9' } }), ...ROUTES] })} />);
    expect(ids()).toEqual([...opened, 'deposit-route-late']);
  });

  it('closes on back, and leaves back alone while closed', () => {
    render(<DepositRoutePicker {...props()} />);
    expect(mockBack?.()).toBe(false);
    fireEvent.click(toggle());
    act(() => {
      expect(mockBack?.()).toBe(true);
    });
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows the list once and closes it when it takes over from a pick on another page', () => {
    jest.useFakeTimers();
    render(<DepositRoutePicker {...props({ closeOnMount: true })} />);
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    act(() => {
      jest.advanceTimersByTime(100);
    });
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
  });
});
