import React from 'react';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { hapticLight } from 'lib/mobile/haptics';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';

import { DepositAmountView, type DepositAmountViewProps } from './DepositAmountView';
import type { DepositRouteOption } from './DepositRoutePicker';
import type { DepositFee } from './types';

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) => (params ? `${key} ${JSON.stringify(params)}` : key)
  })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));
jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId }: { faucetId: string | undefined }) => <span data-testid={`logo-${faucetId}`} />
}));
jest.mock('components/NetworkChip', () => ({
  NetworkLogo: ({ network }: { network?: string }) => <span data-testid={`network-${network}`} />
}));

const USDC = { symbol: 'USDC', logoFaucetId: 'usdcx-faucet' };
const USDCX = { symbol: 'USDCx', logoFaucetId: 'usdcx-faucet' };
const ETHEREUM = { id: 'ethereum', name: 'Ethereum' };

const EPOCH: DepositRouteOption = { id: 'epoch', name: 'Epoch', arrivesIn: 'About 2 minutes', selected: true };
const CIRCLE: DepositRouteOption = { id: 'usdcx', name: 'Circle', arrivesIn: 'About 2 minutes', selected: false };

function props(overrides: Partial<DepositAmountViewProps> = {}): DepositAmountViewProps {
  return {
    amount: '',
    onAmountChange: jest.fn(),
    decimals: 6,
    sourceToken: USDC,
    receivedToken: USDCX,
    network: ETHEREUM,
    onSelectToken: jest.fn(),
    bridgeFee: { kind: 'rate', text: '0.3%' },
    routeName: 'Epoch',
    routes: [EPOCH],
    onSelectRoute: jest.fn(),
    arrivesIn: 'About 2 minutes',
    isValidAmount: false,
    onReview: jest.fn(),
    ...overrides
  };
}

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe('DepositAmountView', () => {
  it('draws the empty receipt: the rate, the route, the arrival, the gas and a 0.00 total', () => {
    render(<DepositAmountView {...props()} />);
    expect(screen.queryByText('depositFlowDepositAmount')).not.toBeInTheDocument();
    expect(screen.getByTestId('deposit-amount-input')).toHaveAccessibleName('amount');
    expect(screen.getByTestId('deposit-amount-input')).toHaveAttribute('placeholder', '0');
    expect(screen.getByTestId('deposit-receipt-fee')).toHaveTextContent('0.3%');
    expect(screen.getByTestId('deposit-receipt-route')).toHaveTextContent('Epoch');
    expect(screen.queryByTestId('deposit-route-change')).not.toBeInTheDocument();
    expect(screen.getByTestId('deposit-receipt-arrival')).toHaveTextContent('About 2 minutes');
    expect(screen.getByTestId('deposit-receipt-gas')).toHaveTextContent('depositFlowPaidByBread');
    expect(screen.getByTestId('deposit-receipt-total-amount')).toHaveTextContent('0.00 USDCx');
    expect(screen.getByTestId('deposit-amount-usd')).toHaveTextContent('depositFlowUsdEstimate {"value":"$0.00"}');
    expect(screen.getByTestId('deposit-amount-review')).toBeDisabled();
    expect(screen.queryByTestId('deposit-cap-notice')).not.toBeInTheDocument();
  });

  it('shows a quoted fee with a minus sign, the total and both USD lines', () => {
    render(
      <DepositAmountView
        {...props({
          amount: '70.25',
          amountUsd: 70.25,
          bridgeFee: { kind: 'amount', value: { amount: 210000n, decimals: 6 } },
          received: { amount: '70.04' },
          receivedUsd: 70.04,
          isValidAmount: true
        })}
      />
    );
    expect(screen.getByTestId('deposit-amount-input')).toHaveValue('70.25');
    expect(screen.getByTestId('deposit-amount-usd')).toHaveTextContent('depositFlowUsdEstimate {"value":"$70.25"}');
    expect(screen.getByTestId('deposit-receipt-fee')).toHaveTextContent('− 0.21 USDC');
    expect(screen.getByTestId('deposit-receipt-total-amount')).toHaveTextContent('70.04 USDCx');
    expect(screen.getByTestId('deposit-receipt-total-amount').parentElement).not.toHaveClass('text-[20px]');
    expect(screen.getByTestId('deposit-receipt-total')).toHaveTextContent('depositFlowUsdEstimate {"value":"$70.04"}');
    expect(screen.getByTestId('deposit-amount-review')).toBeEnabled();
  });

  it('shows no USD line for a typed amount with no price', () => {
    render(<DepositAmountView {...props({ amount: '5' })} />);
    expect(screen.getByTestId('deposit-amount-usd')).toBeEmptyDOMElement();
  });

  it('marks the total as an estimate and shows the minimum in its own row, only when there is a minimum', () => {
    const view = render(<DepositAmountView {...props({ received: { amount: '1.71' } })} />);
    expect(screen.getByTestId('deposit-receipt-total-amount')).not.toHaveTextContent('≈');
    expect(screen.queryByTestId('deposit-receipt-received-minimum')).not.toBeInTheDocument();

    view.rerender(
      <DepositAmountView {...props({ received: { amount: '1.71' }, receivedMinimum: { amount: '1.47' } })} />
    );
    expect(screen.getByTestId('deposit-receipt-total-amount')).toHaveTextContent('≈ 1.71');
    const minimum = screen.getByTestId('deposit-receipt-received-minimum');
    expect(minimum).toHaveTextContent('oneClickMinimumReceived');
    expect(minimum).toHaveTextContent('1.47');
  });

  it('drops the total to 20px when it is longer than 8 characters', () => {
    render(<DepositAmountView {...props({ received: { amount: '123456.78' } })} />);
    expect(screen.getByTestId('deposit-receipt-total-amount').parentElement).toHaveClass('text-[20px]');
  });

  it('shows "None" for a route with no fee and leaves out the arrival time when there is none', () => {
    render(<DepositAmountView {...props({ bridgeFee: { kind: 'none' }, arrivesIn: undefined })} />);
    expect(screen.getByTestId('deposit-receipt-fee')).toHaveTextContent('none');
    expect(screen.queryByTestId('deposit-receipt-arrival')).not.toBeInTheDocument();
  });

  it('shows the estimated relay fee in its own receipt row, and none without an estimate', () => {
    const { rerender } = render(
      <DepositAmountView {...props({ relayFeeEstimate: { kind: 'amount', value: { amount: '0.05' } } })} />
    );

    const row = screen.getByTestId('deposit-receipt-relay-fee-estimate');
    expect(row).toHaveTextContent('depositFlowRelayFeeEstimate');
    expect(row).toHaveTextContent('0.05 USDC');

    rerender(<DepositAmountView {...props()} />);
    expect(screen.queryByTestId('deposit-receipt-relay-fee-estimate')).toBeNull();
  });

  it('names the relay fee row with the label of the route when it gives one', () => {
    const relayFee: DepositFee = { kind: 'amount', value: { amount: '0.1' } };
    const { rerender } = render(<DepositAmountView {...props({ relayFee, relayFeeLabel: 'Maximum relay fee' })} />);

    const row = screen.getByTestId('deposit-receipt-relay-fee');
    expect(row).toHaveTextContent('Maximum relay fee');
    expect(row).not.toHaveTextContent('depositFlowRelayFee');

    rerender(<DepositAmountView {...props({ relayFee })} />);
    expect(screen.getByTestId('deposit-receipt-relay-fee')).toHaveTextContent('depositFlowRelayFee');
  });

  it('accepts decimals up to the token scale and refuses anything else', () => {
    const onAmountChange = jest.fn();
    render(<DepositAmountView {...props({ onAmountChange, decimals: 2 })} />);
    const input = screen.getByTestId('deposit-amount-input');
    fireEvent.change(input, { target: { value: '1,5' } });
    expect(onAmountChange).toHaveBeenLastCalledWith('1.5');
    fireEvent.change(input, { target: { value: '007' } });
    expect(onAmountChange).toHaveBeenLastCalledWith('7');
    onAmountChange.mockClear();
    fireEvent.change(input, { target: { value: '1.234' } });
    fireEvent.change(input, { target: { value: '12a' } });
    expect(onAmountChange).not.toHaveBeenCalled();
  });

  it('opens the token sheet and, with more than one route, the list of routes', () => {
    const onSelectToken = jest.fn();
    const onSelectRoute = jest.fn();
    render(<DepositAmountView {...props({ onSelectToken, onSelectRoute, routes: [EPOCH, CIRCLE] })} />);
    const selector = screen.getByTestId('deposit-token-selector');
    expect(selector).toHaveAttribute(
      'aria-label',
      'depositFlowTokenOnNetworkChange {"token":"USDC","network":"Ethereum"}'
    );
    expect(screen.getByTestId('network-ethereum')).toBeInTheDocument();
    fireEvent.click(selector);
    expect(onSelectToken).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('deposit-route-change'));
    fireEvent.click(screen.getByTestId('deposit-route-usdcx'));
    expect(onSelectRoute).toHaveBeenCalledWith('usdcx');
    expect(hapticLight).toHaveBeenCalledTimes(2);
  });

  it('reviews a valid amount', () => {
    const onReview = jest.fn();
    render(<DepositAmountView {...props({ amount: '5', isValidAmount: true, onReview })} />);
    fireEvent.click(screen.getByTestId('deposit-amount-review'));
    expect(onReview).toHaveBeenCalledTimes(1);
  });

  it('shows the cap notice with the cap and the caller notice', () => {
    render(<DepositAmountView {...props({ depositCapUsd: 1232, notice: <p data-testid="other-notice">other</p> })} />);
    expect(screen.getByTestId('deposit-cap-notice')).toHaveTextContent('depositFlowOverCapTitle');
    expect(screen.getByTestId('deposit-cap-notice')).toHaveTextContent('depositFlowOverCapBody {"cap":"$1,232"}');
    expect(screen.getByTestId('other-notice')).toBeInTheDocument();
  });

  it('takes the extension sizes', () => {
    render(<DepositAmountView {...props({ layout: 'extension' })} />);
    expect(screen.getByTestId('deposit-receipt')).toHaveClass('mt-3.5');
  });

  it('drops the minus sign of a fee that comes on top of the amount', () => {
    const fee = { kind: 'amount', value: { amount: '0.21' } } satisfies DepositAmountViewProps['bridgeFee'];
    const { rerender } = render(<DepositAmountView {...props({ bridgeFee: fee })} />);
    expect(screen.getByTestId('deposit-receipt-fee')).toHaveTextContent('− 0.21 USDC');
    rerender(<DepositAmountView {...props({ bridgeFee: fee, bridgeFeeDeducted: false })} />);
    expect(screen.getByTestId('deposit-receipt-fee')).toHaveTextContent(/^depositFlowBridgeFee0\.21 USDC$/);
  });

  it('names who pays the gas when the route says so, and draws a field under the receipt', () => {
    render(
      <DepositAmountView
        {...props({
          networkGas: 'Included in fee',
          field: <input data-testid="extra-field" />,
          depositCapUsd: 1232
        })}
      />
    );
    expect(screen.getByTestId('deposit-receipt-gas')).toHaveTextContent('Included in fee');
    const field = screen.getByTestId('extra-field');
    // The field comes before the notices.
    expect(field.compareDocumentPosition(screen.getByTestId('deposit-cap-notice'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
  });

  it('reports the cap notices with the cap error ids', () => {
    jest.useFakeTimers();
    const { rerender } = render(<DepositAmountView {...props({ depositCapUsd: 1232 })} />);
    jest.advanceTimersByTime(1000);
    expect(reportUserVisibleError).toHaveBeenLastCalledWith('bridgeDepositBalanceCapExceeded', 'notice');

    rerender(<DepositAmountView {...props({ depositCapUnpriced: 'No price for USDC' })} />);
    expect(screen.queryByTestId('deposit-cap-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('deposit-cap-unpriced')).toHaveTextContent('No price for USDC');
    jest.advanceTimersByTime(1000);
    expect(reportUserVisibleError).toHaveBeenLastCalledWith('bridgeDepositBalanceCapUnpriced', 'notice');
    jest.useRealTimers();
  });
});
