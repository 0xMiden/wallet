import React from 'react';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import type { FailedEpochDeposit } from 'lib/epoch/returned-deposit';
import type { RelayAccountTarget } from 'lib/evm-relay/use-relay-account';
import { retryDepositFieldsOf } from 'screens/deposit-flow/pending-deposit-route';

import { decodeRelayDepositForm } from './relay-deposit-record';
import { ReturnedDepositAction } from './ReturnedDepositAction';

const ADDRESS = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
const OTHER_ADDRESS = '0x00000000000000000000000000000000000000e5';
const BASE = 8453;
const mockUsdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) => [key, ...Object.values(values ?? {})].join('|')
  })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticMedium: jest.fn() }));
const mockPaths: string[] = [];
jest.mock('lib/woozie', () => ({ navigate: (path: string) => mockPaths.push(path) }));
jest.mock('lib/miden/repo', () => ({ transactions: {} }));
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => ({ status: 'ready' })
}));
jest.mock('screens/send-flow/bridge-networks', () => ({ getBridgeNetworkByChainId: () => ({ name: 'Base' }) }));
jest.mock('lib/store', () => ({
  useWalletStore: (select: (state: { currentAccount: { publicKey: string } }) => unknown) =>
    select({ currentAccount: { publicKey: 'miden-account' } })
}));
let mockSource: { accountPublicKey: string; address: string } | null = null;
jest.mock('lib/evm-relay/source', () => ({ relaySourceOf: () => mockSource }));
const mockRecord = jest.fn(async (_txId: string) => undefined);
jest.mock('lib/epoch/returned-deposit-watch', () => ({ recordFundsAtSource: (txId: string) => mockRecord(txId) }));

// The Epoch tokens of the chain, and the rows that the deposit form offers.
let mockEpochTokens: { key: string; symbol: string; address: string; decimals: number }[] = [];
jest.mock('lib/remote-config/values', () => ({ selectEpochDepositTokens: () => mockEpochTokens }));
let mockRoutes: string[] = [];
jest.mock('./relay-token-choices', () => ({
  depositSourceNetworks: () => [],
  relayTokenChoices: () => [{ token: 'CIRCLE_USDC', address: mockUsdc, routes: mockRoutes }]
}));

// What the relay service reads at the address. Undefined: no read has passed.
let mockBalance: bigint | undefined;
const mockTargets: RelayAccountTarget[] = [];
jest.mock('lib/evm-relay/use-relay-account', () => ({
  useRelayAccount: (target: RelayAccountTarget) => {
    mockTargets.push(target);
    return {
      account:
        mockBalance === undefined || !target.address
          ? undefined
          : { balances: [{ token: mockUsdc, balance: mockBalance }] }
    };
  }
}));

const DEPOSIT: FailedEpochDeposit = {
  sourceAddress: '0xABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD',
  sourceChainId: BASE,
  sourceAmount: '11.4',
  sourceSymbol: 'USDC'
};

const renderAction = (deposit: Partial<FailedEpochDeposit> = {}) =>
  render(<ReturnedDepositAction txId="row-1" deposit={{ ...DEPOSIT, ...deposit }} />);

beforeEach(() => {
  mockPaths.length = 0;
  mockTargets.length = 0;
  mockRecord.mockClear();
  mockSource = { accountPublicKey: 'miden-account', address: ADDRESS };
  mockEpochTokens = [{ key: 'USDC', symbol: 'USDC', address: mockUsdc, decimals: 6 }];
  mockRoutes = ['usdcx', 'epoch'];
  mockBalance = 11_397_875n;
});
afterEach(cleanup);

describe('ReturnedDepositAction', () => {
  it('opens the deposit form on the returned balance, which is less than the amount sent', () => {
    renderAction();

    expect(screen.getByTestId('epoch-deposit-returned')).toHaveTextContent(
      'epochDepositReturnedBody|11.397875 USDC|Base'
    );
    fireEvent.click(screen.getByTestId('epoch-deposit-returned-retry'));

    expect(mockPaths).toHaveLength(1);
    const path = mockPaths[0] ?? '';
    expect(decodeRelayDepositForm(retryDepositFieldsOf(path.slice(path.indexOf('?'))))).toEqual({
      token: 'CIRCLE_USDC',
      chainId: BASE,
      route: 'epoch',
      amount: '11.397875'
    });
  });

  it('records the funds that it reads, one time', () => {
    const { rerender } = renderAction();
    rerender(<ReturnedDepositAction txId="row-1" deposit={{ ...DEPOSIT }} />);

    expect(mockRecord.mock.calls).toEqual([['row-1']]);
  });

  it('takes no more than the failed deposit when the address holds more', () => {
    mockBalance = 50_000_000n;
    renderAction();

    expect(screen.getByTestId('epoch-deposit-returned')).toHaveTextContent('epochDepositReturnedBody|11.4 USDC|Base');
  });

  it.each([
    ['the balance is not read yet', undefined],
    ['the address is empty', 0n],
    ['only a small rest is there', 5_699_999n]
  ])('shows and records nothing while %s', (_case, balance) => {
    mockBalance = balance;
    renderAction();

    expect(screen.queryByTestId('epoch-deposit-returned')).not.toBeInTheDocument();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it.each([
    ['the account has no deposit address', () => (mockSource = null)],
    [
      'another address made the deposit',
      () => (mockSource = { accountPublicKey: 'miden-account', address: OTHER_ADDRESS })
    ],
    ['Epoch does not take the token now', () => (mockEpochTokens = [])],
    [
      'the symbol names two tokens',
      () => mockEpochTokens.push({ key: 'USDC2', symbol: 'USDC', address: OTHER_ADDRESS, decimals: 6 })
    ]
  ])('reads no balance and shows nothing when %s', (_case, arrange) => {
    arrange();
    renderAction();

    expect(mockTargets.map(target => target.address)).toEqual([null]);
    expect(screen.queryByTestId('epoch-deposit-returned')).not.toBeInTheDocument();
  });

  it('offers no button while the deposit form has no Fast route for the token, but still records the funds', () => {
    mockRoutes = ['usdcx'];
    renderAction();

    expect(screen.queryByTestId('epoch-deposit-returned')).not.toBeInTheDocument();
    expect(mockRecord).toHaveBeenCalledWith('row-1');
  });

  it('finds the token by the contract that the row has, whatever its symbol', () => {
    renderAction({ tokenAddress: '0x833589FCD6EDB6E08F4C7C32D4F71B54BDA02913', sourceSymbol: 'Old name' });

    expect(screen.getByTestId('epoch-deposit-returned')).toBeInTheDocument();
  });
});
