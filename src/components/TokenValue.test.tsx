import React from 'react';

import { render, screen } from '@testing-library/react';

import { TokenValue } from './TokenValue';

jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId }: { faucetId: string | undefined }) => (
    <span data-testid="token-logo" data-faucet={faucetId ?? ''} />
  )
}));

describe('TokenValue', () => {
  it('leads the value with the logo of its own faucet', () => {
    render(<TokenValue faucetId="faucet-1">0.5 USDCX</TokenValue>);
    const logo = screen.getByTestId('token-logo');
    expect(logo).toHaveAttribute('data-faucet', 'faucet-1');
    expect(logo.parentElement).toHaveTextContent('0.5 USDCX');
    expect(logo.nextSibling?.textContent).toBe('0.5 USDCX');
  });
});
