import { renderHook } from '@testing-library/react';

import { useRelayRedeposit } from './useRelayRedeposit';

const ADDRESS = '0x00000000000000000000000000000000000000AA';
const OTHER = '0x00000000000000000000000000000000000000bb';

let mockFullPage = false;
jest.mock('app/env', () => ({ useAppEnv: () => ({ fullPage: mockFullPage }) }));
let mockExtension = false;
jest.mock('lib/platform', () => ({ isExtension: () => mockExtension }));
const mockAccount = { publicKey: 'account' };
jest.mock('lib/store', () => ({
  useWalletStore: (select: (state: { currentAccount: typeof mockAccount }) => unknown) =>
    select({ currentAccount: mockAccount })
}));
let mockRelayAddress: string | null = null;
jest.mock('lib/evm-relay/source', () => ({
  relaySourceOf: () => (mockRelayAddress === null ? null : { accountPublicKey: 'account', address: mockRelayAddress })
}));
let mockMode = 'deposit-address';
jest.mock('lib/settings/deposit-mode', () => ({
  useDepositMode: (relayAvailable: boolean) => (relayAvailable ? mockMode : 'connect-wallet')
}));

beforeEach(() => {
  mockFullPage = false;
  mockExtension = false;
  mockRelayAddress = ADDRESS.toLowerCase();
  mockMode = 'deposit-address';
});

const available = () => renderHook(() => useRelayRedeposit(ADDRESS)).result.current;

it('is true for the deposit address of the current account, on mobile and in the extension popup', () => {
  expect(available()).toBe(true);
  mockFullPage = true;
  expect(available()).toBe(true);
  mockExtension = true;
  mockFullPage = false;
  expect(available()).toBe(true);
});

it('is false for the deposit address of another account, and with the relay off', () => {
  mockRelayAddress = OTHER;
  expect(available()).toBe(false);
  mockRelayAddress = null;
  expect(available()).toBe(false);
});

it('is false while the Deposit page deposits from an external wallet', () => {
  mockMode = 'connect-wallet';
  expect(available()).toBe(false);
});

it('is false in the full-page window of the extension, which draws the Command bridge', () => {
  mockExtension = true;
  mockFullPage = true;
  expect(available()).toBe(false);
});
