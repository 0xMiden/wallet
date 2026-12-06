import type { EpochIntentSDK, GetTaskDataParams, IntentQuoteResult } from '@epoch-protocol/epoch-intents-sdk';

import { buildEVMToMidenTaskDataParams, getEVMToMidenSendQuote, normalizeMidenIdToHex } from './bridge';
import { MIDEN_DESTINATION_CHAIN_ID } from './config';
import type { EVMToMidenSendParams } from './types';

jest.mock('@miden-sdk/miden-sdk', () => ({
  AccountId: {
    fromHex: (value: string) => {
      if (!/^0x[0-9a-f]{28,32}$/.test(value)) throw new Error('hex encoded data must start with 0x');
      return { toString: () => value };
    }
  },
  // An underscore stands in for a routing suffix the SDK's bech32 decoder rejects.
  Address: {
    fromBech32: (value: string) => {
      if (value.includes('_')) throw new Error('invalid note tag length');
      return { accountId: () => ({ toString: () => `0x${value.slice(value.indexOf('1') + 1)}` }) };
    }
  }
}));

it('normalizes an id with an uppercase 0X prefix to its 0x form', () => {
  expect(normalizeMidenIdToHex('0X0123456789abcdef0123456789abcd')).toBe('0x0123456789abcdef0123456789abcd');
});

it('normalizes a composite address whose routing suffix the bech32 parser rejects to its address part', () => {
  expect(normalizeMidenIdToHex('mtst10123456789abcdef0123456789abcd_qruqqypuyph')).toBe(
    '0x0123456789abcdef0123456789abcd'
  );
});

const SPONSOR = '0x00000000000000000000000000000000000000aa';
const DEPOSIT = '5000000';
const RECEIVE = '4999512';

const sendParams: EVMToMidenSendParams = {
  sourceChainId: 11155111,
  destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
  evmSourceAddress: SPONSOR,
  evmTokenAddress: '0x0000000000000000000000000000000000000002',
  midenRecipientId: '0x0123456789abcdef0123456789abcd',
  midenFaucetId: '0x123456789abcdef0123456789abcde',
  tokenInAmount: DEPOSIT
};

const quoteResult = (overrides: Partial<IntentQuoteResult> = {}): IntentQuoteResult => ({
  success: true,
  resourceLockRequired: false,
  transactions: [],
  tokenIn: DEPOSIT,
  tokenOut: RECEIVE,
  ...overrides
});

/** An SDK whose `getIntentQuote` answers the given results in order. `getTaskData` gives the task data back. */
function fakeSdk(...results: IntentQuoteResult[]) {
  const getTaskData = jest.fn(async (params: GetTaskDataParams) => ({
    taskTypeString: `task-${params.intentData.minTokenOut}`,
    intentData: params.intentData
  }));
  const getIntentQuote = jest.fn<
    ReturnType<EpochIntentSDK['getIntentQuote']>,
    Parameters<EpochIntentSDK['getIntentQuote']>
  >();
  for (const result of results) getIntentQuote.mockResolvedValueOnce(result);
  return { getTaskData, getIntentQuote };
}

describe('getEVMToMidenSendQuote', () => {
  it('asks a discovery quote with no floor, then the quote to sign with its tokenOut as the floor', async () => {
    const sdk = fakeSdk(quoteResult(), quoteResult());

    const quote = await getEVMToMidenSendQuote(sdk, sendParams, SPONSOR);

    expect(sdk.getTaskData.mock.calls.map(([params]) => params.intentData)).toEqual([
      expect.objectContaining({ tokenInAmount: DEPOSIT, minTokenOut: '0' }),
      expect.objectContaining({ tokenInAmount: DEPOSIT, minTokenOut: RECEIVE })
    ]);
    expect(sdk.getIntentQuote).toHaveBeenCalledTimes(2);
    expect(sdk.getIntentQuote).toHaveBeenLastCalledWith(
      expect.objectContaining({ sponsorAddress: SPONSOR, taskTypeString: `task-${RECEIVE}`, isNative: false })
    );
    // The returned quote is the second one: its task data has the floor, and its params name what arrives.
    expect(quote.taskTypeString).toBe(`task-${RECEIVE}`);
    expect(quote.params).toEqual({ ...sendParams, minTokenOut: RECEIVE });
    expect(quote.quoteResult.tokenIn).toBe(DEPOSIT);
  });

  it('accepts a discovery quote with no tokenIn', async () => {
    const sdk = fakeSdk(quoteResult({ tokenIn: undefined }), quoteResult());

    await expect(getEVMToMidenSendQuote(sdk, sendParams, SPONSOR)).resolves.toMatchObject({
      params: { minTokenOut: RECEIVE }
    });
  });

  it('rejects with the error of a refused discovery quote, and asks nothing more', async () => {
    const sdk = fakeSdk(quoteResult({ success: false, error: "A quote isn't available for this intent" }));

    await expect(getEVMToMidenSendQuote(sdk, sendParams, SPONSOR)).rejects.toThrow(
      "A quote isn't available for this intent"
    );
    expect(sdk.getIntentQuote).toHaveBeenCalledTimes(1);
  });

  it.each([['0'], [undefined], ['1.5'], ['']])('refuses a discovery quote whose tokenOut is %p', async tokenOut => {
    const sdk = fakeSdk(quoteResult({ tokenOut }));

    await expect(getEVMToMidenSendQuote(sdk, sendParams, SPONSOR)).rejects.toThrow('gives nothing on Miden');
    expect(sdk.getIntentQuote).toHaveBeenCalledTimes(1);
  });

  it('refuses a discovery quote for another deposit', async () => {
    const sdk = fakeSdk(quoteResult({ tokenIn: '4999999' }));

    await expect(getEVMToMidenSendQuote(sdk, sendParams, SPONSOR)).rejects.toThrow('different deposit');
    expect(sdk.getIntentQuote).toHaveBeenCalledTimes(1);
  });

  it('rejects with the error of a refused quote to sign', async () => {
    const sdk = fakeSdk(quoteResult(), quoteResult({ success: false, error: 'no route' }));

    await expect(getEVMToMidenSendQuote(sdk, sendParams, SPONSOR)).rejects.toThrow('no route');
  });

  it.each([['5000001'], [undefined]])('refuses a quote to sign whose tokenIn is %p', async tokenIn => {
    const sdk = fakeSdk(quoteResult(), quoteResult({ tokenIn }));

    await expect(getEVMToMidenSendQuote(sdk, sendParams, SPONSOR)).rejects.toThrow('different deposit');
  });

  it.each([['0'], [''], ['1.5']])('asks no quote for a deposit of %p', async tokenInAmount => {
    const sdk = fakeSdk();

    await expect(getEVMToMidenSendQuote(sdk, { ...sendParams, tokenInAmount }, SPONSOR)).rejects.toThrow(
      'tokenInAmount'
    );
    expect(sdk.getTaskData).not.toHaveBeenCalled();
  });

  it('quotes a native deposit as native', async () => {
    const sdk = fakeSdk(quoteResult(), quoteResult());

    await getEVMToMidenSendQuote(sdk, { ...sendParams, isNative: true }, SPONSOR);
    expect(sdk.getIntentQuote.mock.calls.map(([params]) => params.isNative)).toEqual([true, true]);
  });
});

describe('buildEVMToMidenTaskDataParams', () => {
  it('puts a fixed deposit in the task data, else 0', () => {
    const { tokenInAmount: _deposit, ...reverse } = sendParams;
    expect(buildEVMToMidenTaskDataParams({ ...sendParams, minTokenOut: RECEIVE }).intentData.tokenInAmount).toBe(
      DEPOSIT
    );
    expect(buildEVMToMidenTaskDataParams({ ...reverse, minTokenOut: RECEIVE }).intentData.tokenInAmount).toBe('0');
  });

  it('refuses a fixed deposit with no floor', () => {
    expect(() => buildEVMToMidenTaskDataParams({ ...sendParams, minTokenOut: '0' })).toThrow('minTokenOut');
  });
});
