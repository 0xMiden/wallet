import { markReownAbsenceReason, walletRaised } from 'lib/telemetry/bridge-receive-failure';
import { markReownNativeFailure } from 'lib/walletconnect/native-request-failure';

import { buildEVMToMidenIntent } from './bridge';
import { MIDEN_DESTINATION_CHAIN_ID } from './config';

jest.mock('lib/miden/activity', () => ({ updateEarnDepositStatus: jest.fn() }));
jest.mock('./earn-note', () => ({ createEarnP2IDENote: jest.fn() }));
jest.mock('./sdk', () => ({ getEpochReadOnlySdk: jest.fn() }));

const SPONSOR = '0x00000000000000000000000000000000000000aa';
const TOKEN = '0x0000000000000000000000000000000000000002';

const params = {
  sourceChainId: 11155111,
  destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
  evmSourceAddress: SPONSOR,
  evmTokenAddress: TOKEN,
  midenRecipientId: '0x0123456789abcdef0123456789abcd',
  midenFaucetId: '0x123456789abcdef0123456789abcde',
  minTokenOut: '1000000',
  preFetchedQuote: {
    taskTypeString: 'task',
    intentData: { tokenIn: TOKEN, tokenInAmount: '0' },
    quoteResult: { success: true, resourceLockRequired: true, transactions: [], tokenIn: '1000000' },
    params: {
      sourceChainId: 11155111,
      destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
      evmSourceAddress: SPONSOR,
      evmTokenAddress: TOKEN,
      midenRecipientId: '0x0123456789abcdef0123456789abcd',
      midenFaucetId: '0x123456789abcdef0123456789abcde',
      minTokenOut: '1000000'
    }
  }
};

const balances = (...values: string[]) => {
  const fn = jest.fn();
  for (const balance of values) {
    fn.mockResolvedValueOnce([{ depositId: '42', symbol: '', balance, decimals: 0, withdrawStatus: 'Disabled' }]);
  }
  return fn;
};

const refusedSolve = jest.fn(async () => {
  throw new Error('Nonce has already been used; request a fresh nonce');
});
const getTaskData = jest.fn();

beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => undefined));
afterEach(() => jest.restoreAllMocks());

it('keeps a marked SDK solve rejection diagnostic-only without repeating the solve', async () => {
  const cause = new Error('An unknown RPC error occurred. Details: Request expired');
  expect(
    markReownNativeFailure(cause, {
      nativeOrigin: 'request_expired',
      requestAge: 'over_300s',
      published: 'confirmed',
      backgrounded: 'yes'
    })
  ).toBe(true);
  const solveIntent = jest.fn().mockRejectedValue(cause);

  const intent = await buildEVMToMidenIntent({ getTaskData, solveIntent }, params);

  expect(solveIntent).toHaveBeenCalledTimes(1);
  expect(intent.error).toBe(cause.message);
  expect(console.error).toHaveBeenCalledWith('[EpochBridge] EVM→Miden solveIntent failed:', cause);
  expect(intent).not.toHaveProperty('nativeFailure');
});

it.each([
  ['unmarked Error', new Error('failed for 0x00000000000000000000000000000000000000aa'), 'unmarked_object'],
  ['walletRaised Error', walletRaised(new Error('wallet raised')), 'wallet_raised'],
  [
    'marked terms_changed Error',
    markReownAbsenceReason(walletRaised(new Error('terms changed')), 'terms_changed'),
    'terms_changed'
  ],
  ['non-object rejection', null, 'non_object_rejection'],
  ['string rejection', 'raw rejection text 0x1234', 'string_rejection']
])('preserves closed errorAbsenceReason for %s without adding nativeFailure', async (_label, thrown, expected) => {
  const solveIntent = jest.fn().mockRejectedValue(thrown);

  const intent = await buildEVMToMidenIntent({ getTaskData, solveIntent }, params);

  expect(intent.errorAbsenceReason).toBe(expected);
  expect(intent).not.toHaveProperty('nativeFailure');
});

it('reports the deposit that a refused allocation left in the lock (#2120)', async () => {
  const getDepositedBalances = balances('5', '1000005');

  const intent = await buildEVMToMidenIntent({ getTaskData, solveIntent: refusedSolve, getDepositedBalances }, params);

  expect(intent.error).toBe('Nonce has already been used; request a fresh nonce');
  expect(intent.strandedDeposit).toEqual({ lockId: '42', amount: '1000000', tokenAddress: TOKEN });
});

it('reports no deposit when the solve failed before the deposit', async () => {
  const getDepositedBalances = balances('5', '5');

  const intent = await buildEVMToMidenIntent({ getTaskData, solveIntent: refusedSolve, getDepositedBalances }, params);

  expect(intent.error).toBeDefined();
  expect(intent.strandedDeposit).toBeUndefined();
});

it('reports no deposit when the lock could not be read before the solve', async () => {
  const getDepositedBalances = jest.fn();
  getDepositedBalances.mockRejectedValueOnce(new Error('rpc down'));
  getDepositedBalances.mockResolvedValueOnce([
    { depositId: '42', symbol: '', balance: '2000000', decimals: 0, withdrawStatus: 'Disabled' }
  ]);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);

  const intent = await buildEVMToMidenIntent({ getTaskData, solveIntent: refusedSolve, getDepositedBalances }, params);

  expect(getDepositedBalances).toHaveBeenCalledTimes(2);
  expect(intent.error).toBe('Nonce has already been used; request a fresh nonce');
  expect(intent.strandedDeposit).toBeUndefined();
});

it('reads the native lock at the zero address', async () => {
  const getDepositedBalances = balances('0', '7');

  const intent = await buildEVMToMidenIntent(
    { getTaskData, solveIntent: refusedSolve, getDepositedBalances },
    { ...params, isNative: true }
  );

  expect(getDepositedBalances).toHaveBeenCalledWith(SPONSOR, [
    { address: '0x0000000000000000000000000000000000000000', symbol: '', decimals: 0 }
  ]);
  expect(intent.strandedDeposit).toEqual({
    lockId: '42',
    amount: '7',
    tokenAddress: '0x0000000000000000000000000000000000000000'
  });
});

it('does not read the lock again after a solve that succeeds', async () => {
  const getDepositedBalances = balances('5');
  const solveIntent = jest.fn(async () => ({ nonce: '9' }));

  const intent = await buildEVMToMidenIntent({ getTaskData, solveIntent, getDepositedBalances }, params);

  expect(intent.error).toBeUndefined();
  expect(intent.strandedDeposit).toBeUndefined();
  expect(getDepositedBalances).toHaveBeenCalledTimes(1);
});
