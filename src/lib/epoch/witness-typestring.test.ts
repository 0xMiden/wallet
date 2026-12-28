import {
  EVM_TO_MIDEN_EXTRA_TYPESTRING,
  MIDEN_TO_EVM_EXTRA_TYPESTRING,
  validateWitnessTypeString
} from '@epoch-protocol/epoch-intents-sdk';

import {
  buildEpochTaskDataParams,
  buildEVMToMidenIntent,
  buildEVMToMidenTaskDataParams,
  evmToMidenMinTokenOut,
  normalizeMidenIdToHex
} from './bridge';
import { MIDEN_DESTINATION_CHAIN_ID } from './config';
import { buildEarnTaskDataParams } from './earn';
import { TEST_EARN_MARKET } from './testing/bridge-config';
import type { EVMToMidenIntentParams } from './types';

jest.mock('lib/miden/activity', () => ({ updateEarnDepositStatus: jest.fn() }));
jest.mock('./earn-note', () => ({ createEarnP2IDENote: jest.fn() }));
jest.mock('./sdk', () => ({ getEpochReadOnlySdk: jest.fn() }));

const midenSourceAccount = '0x0123456789abcdef0123456789abcd';
const midenFaucetId = '0x123456789abcdef0123456789abcde';
const evmRecipient = '0x0000000000000000000000000000000000000001' as const;

describe('Miden witness typestrings', () => {
  it('keeps the canonical Miden suffix last for Earn positions', () => {
    const task = buildEarnTaskDataParams({
      midenSourceAccount,
      midenFaucetId,
      depositAmount: '1000000',
      evmRecipient,
      midenReclaimHeight: 1234,
      market: TEST_EARN_MARKET,
      minTokenOut: '990000'
    });

    expect(task.extraDataTypestring.endsWith(MIDEN_TO_EVM_EXTRA_TYPESTRING)).toBe(true);
    expect(validateWitnessTypeString(task.extraDataTypestring, task.extraData)).toEqual({ valid: true });
  });

  it('keeps the canonical Miden suffix last for bridge sends', () => {
    const task = buildEpochTaskDataParams({
      midenAccountId: midenSourceAccount,
      midenFaucetId,
      midenAmount: '1000000',
      midenReclaimHeight: 1234,
      evmRecipient,
      destinationChainId: 11155111,
      outputTokenAddress: TEST_EARN_MARKET.underlying,
      minTokenOut: '0'
    });

    expect(task.extraDataTypestring?.endsWith(MIDEN_TO_EVM_EXTRA_TYPESTRING)).toBe(true);
    expect(validateWitnessTypeString(task.extraDataTypestring!, task.extraData)).toEqual({ valid: true });
  });
});

describe('EVM to Miden reverse quote', () => {
  const base = {
    sourceChainId: 11155111,
    destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
    evmSourceAddress: evmRecipient,
    evmTokenAddress: '0x0000000000000000000000000000000000000002',
    midenRecipientId: midenSourceAccount,
    midenFaucetId
  };

  it('asks the allocator for the EVM spend: a zero tokenIn, the Miden output and the canonical witness', () => {
    const task = buildEVMToMidenTaskDataParams({ ...base, minTokenOut: '1500000' });

    expect(task.intentData.tokenInAmount).toBe('0');
    expect(task.intentData.minTokenOut).toBe('1500000');
    expect(task.extraDataTypestring).toBe(EVM_TO_MIDEN_EXTRA_TYPESTRING);
    expect(task.extraData).toEqual({
      midenRecipientAccount: normalizeMidenIdToHex(midenSourceAccount),
      midenFaucetId: normalizeMidenIdToHex(midenFaucetId)
    });
    expect(validateWitnessTypeString(task.extraDataTypestring, task.extraData)).toEqual({ valid: true });
  });

  it('has no fixed EVM input to quote from', () => {
    const params: EVMToMidenIntentParams = {
      ...base,
      minTokenOut: '1500000',
      // @ts-expect-error the reverse quote derives the EVM spend, so there is no EVM input amount
      evmAmount: '2'
    };

    expect(buildEVMToMidenTaskDataParams(params).intentData.tokenInAmount).toBe('0');
  });

  it.each([
    ['1.5', '1500000'],
    ['0.0000001', undefined],
    ['0', undefined],
    ['-1', undefined],
    ['abc', undefined]
  ])('turns the typed amount %s into the Miden base units a quote asks for', (amount, units) => {
    expect(evmToMidenMinTokenOut(amount, 6)).toBe(units);
  });

  it('refuses a quote without a Miden output', () => {
    expect(() => buildEVMToMidenTaskDataParams({ ...base, minTokenOut: '0' })).toThrow('minTokenOut');
  });

  it("deposits an ERC-20 by its address, and the chain's native coin at the zero address", () => {
    const erc20 = buildEVMToMidenTaskDataParams({ ...base, minTokenOut: '1500000' });
    expect(erc20.intentData).toMatchObject({ isNative: false, depositTokenAddress: base.evmTokenAddress });

    const native = buildEVMToMidenTaskDataParams({
      ...base,
      evmTokenAddress: '0x0000000000000000000000000000000000000000',
      isNative: true,
      minTokenOut: '500000000'
    });
    expect(native.intentData).toMatchObject({
      isNative: true,
      depositTokenAddress: '0x0000000000000000000000000000000000000000',
      tokenInAmount: '0',
      minTokenOut: '500000000'
    });
    expect(validateWitnessTypeString(native.extraDataTypestring, native.extraData)).toEqual({ valid: true });
  });

  it.each([false, true])('solves a deposit with the native flag it was quoted with (native=%s)', async isNative => {
    const solveIntent = jest.fn(async () => ({ hash: '0xsolve' }));
    const getTaskData = jest.fn(async () => ({ taskTypeString: 'task', intentData: {} }));
    await buildEVMToMidenIntent({ getTaskData, solveIntent }, { ...base, isNative, minTokenOut: '1500000' });

    expect(solveIntent).toHaveBeenCalledWith(expect.objectContaining({ isNative, collateralType: 'evm' }));
  });
});
