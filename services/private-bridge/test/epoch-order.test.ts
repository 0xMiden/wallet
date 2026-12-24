/**
 * @jest-environment node
 */
import { encodeMidenMandateBindingToFelts, EpochIntentSDK, TaskType } from '@epoch-protocol/epoch-intents-sdk';
import { describe, expect, it } from '@jest/globals';
import { createWalletClient, getAddress, http } from 'viem';
import { sepolia } from 'viem/chains';

import { bindingFelts, orderTerms, parseEpochOrder } from '../src/epoch-order';
import { ApiError } from '../src/errors';

const ZERO = `0x${'0'.repeat(40)}`;
const SPONSOR = `0x${'a1'.repeat(20)}`;
const USDC = '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69';
const TYPE =
  'address tokenIn,uint256 tokenInAmount,address tokenOut,uint256 minTokenOut,uint256 destinationChainId,' +
  'bytes4 taskType,bytes32 protocolHashIdentifier,address recipient,uint256 midenReclaimHeight,' +
  'string midenSourceAccount,string midenFaucetId,string midenNoteType,string midenNoteId';

const MANDATE = {
  tokenIn: ZERO,
  tokenInAmount: '6000000',
  tokenOut: USDC,
  minTokenOut: '5651412492059999999',
  destinationChainId: '11155111',
  taskType: '0xb492b7f5',
  protocolHashIdentifier: `0x${'0'.repeat(64)}`,
  recipient: SPONSOR,
  midenReclaimHeight: '1234567',
  midenSourceAccount: '0x68a6cd20cb9efa91799dd052c73aa0',
  midenFaucetId: '0x4cbdcaffe75f0a317482224dae6436',
  midenNoteType: 'P2IDE',
  midenNoteId: ''
};

const { tokenIn: _tokenIn, ...WITHOUT_TOKEN_IN } = MANDATE;

const order = (mandate: object = {}, top: object = {}) => ({
  sponsor: SPONSOR,
  witnessType: TYPE,
  mandate: { ...MANDATE, ...mandate },
  ...top
});

/** Orders with small, usual and largest values. */
const VARIANTS = [
  {},
  { tokenInAmount: '1', minTokenOut: '1', midenReclaimHeight: '1', destinationChainId: '1' },
  { tokenOut: ZERO, recipient: `0x${'0'.repeat(39)}1`, destinationChainId: '8453' },
  {
    tokenInAmount: String(2n ** 64n - 1n),
    minTokenOut: String(2n ** 256n - 1n),
    midenReclaimHeight: String(2 ** 32 - 1),
    recipient: `0x${'f'.repeat(40)}`,
    midenSourceAccount: `0x${'f'.repeat(30)}`
  }
];

/** The task data that the wallet gets from the SDK. The wallet gives checksum addresses. */
function sdkTask(mandate: typeof MANDATE) {
  const walletClient = createWalletClient({
    chain: { ...sepolia, id: 999999999 },
    transport: http('http://127.0.0.1')
  });
  const { midenReclaimHeight, midenSourceAccount, midenFaucetId, midenNoteType, midenNoteId } = mandate;
  return new EpochIntentSDK({ apiBaseUrl: 'http://127.0.0.1', walletClient }).getTaskData({
    taskType: TaskType.GetTokenOut,
    intentData: {
      isNative: false,
      depositTokenAddress: mandate.tokenIn,
      tokenInAmount: mandate.tokenInAmount,
      outputTokenAddress: getAddress(mandate.tokenOut),
      minTokenOut: mandate.minTokenOut,
      destinationChainId: mandate.destinationChainId,
      protocolHashIdentifier: mandate.protocolHashIdentifier,
      recipient: getAddress(mandate.recipient)
    },
    extraDataTypestring:
      'uint256 midenReclaimHeight,' +
      'string midenSourceAccount,string midenFaucetId,string midenNoteType,string midenNoteId',
    extraData: { midenSourceAccount, midenFaucetId, midenNoteType, midenNoteId, midenReclaimHeight }
  });
}

describe('the parity with the Epoch SDK', () => {
  it.each(VARIANTS)('the type, the mandate and the felts of order %# are the same', async changes => {
    const parsed = parseEpochOrder(order(changes));
    const task = await sdkTask({ ...MANDATE, ...changes });
    expect(parsed.witnessType).toBe(task.taskTypeString);
    const lowercase = {
      ...task.intentData,
      tokenOut: task.intentData.tokenOut.toLowerCase(),
      recipient: task.intentData.recipient.toLowerCase()
    };
    expect(parsed.mandate).toEqual(lowercase);
    const expected = encodeMidenMandateBindingToFelts(task.intentData, task.taskTypeString);
    expect(bindingFelts(parsed)).toEqual(expected);
  });

  it('gives different felts for different orders', () => {
    const all = VARIANTS.map(changes => bindingFelts(parseEpochOrder(order(changes))).join());
    expect(new Set(all).size).toBe(VARIANTS.length);
  });
});

describe('parseEpochOrder', () => {
  it('gives one text for each order of the fields', () => {
    const reversed = Object.fromEntries(Object.entries(MANDATE).reverse());
    const parsed = parseEpochOrder({ mandate: reversed, witnessType: TYPE, sponsor: SPONSOR });
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(order()));
    expect(JSON.stringify(parseEpochOrder(parsed))).toBe(JSON.stringify(parsed));
  });

  it.each<[string, unknown]>([
    ['no object', 'order'],
    ['null', null],
    ['an array', [order()]],
    ['a missing sponsor', { witnessType: TYPE, mandate: MANDATE }],
    ['an unknown field', order({}, { note: 'x' })],
    ['a checksum sponsor', order({}, { sponsor: getAddress(SPONSOR) })],
    ['the zero address as sponsor', order({}, { sponsor: ZERO })],
    ['a sponsor with a line end', order({}, { sponsor: `${SPONSOR}\n` })],
    ['a different type', order({}, { witnessType: `${TYPE},uint256 x` })],
    ['a mandate that is no object', order({}, { mandate: [] })],
    ['an unknown mandate field', order({ extra: '1' })],
    ['a missing mandate field', order({}, { mandate: { ...MANDATE, midenNoteId: undefined } })],
    ['a mandate field with a different name', order({}, { mandate: { ...WITHOUT_TOKEN_IN, tokenin: ZERO } })]
  ])('refuses %s', (_name, value) => {
    expect(() => parseEpochOrder(value)).toThrow(ApiError);
  });

  it.each([
    { tokenIn: USDC },
    { tokenInAmount: '0' },
    { tokenInAmount: '01' },
    { tokenInAmount: '-1' },
    { tokenInAmount: '1.5' },
    { tokenInAmount: '0x10' },
    { tokenInAmount: 6000000 },
    { tokenInAmount: String(2n ** 64n) },
    { tokenOut: getAddress(USDC) },
    { tokenOut: USDC.slice(0, -1) },
    { minTokenOut: '0' },
    { minTokenOut: String(2n ** 256n) },
    { minTokenOut: '1'.repeat(100_000) },
    { destinationChainId: '0' },
    { destinationChainId: '9007199254740992' },
    { taskType: '0x00000000' },
    { protocolHashIdentifier: `0x${'1'.repeat(64)}` },
    { recipient: ZERO },
    { recipient: getAddress(SPONSOR) },
    { midenReclaimHeight: '0' },
    { midenReclaimHeight: String(2 ** 32) },
    { midenSourceAccount: '0x68A6cd20cb9efa91799dd052c73aa0' },
    { midenSourceAccount: '68a6cd20cb9efa91799dd052c73aa0' },
    { midenFaucetId: 'mtst1abc' },
    { midenNoteType: 'P2ID' },
    { midenNoteId: `0x${'1'.repeat(64)}` },
    { midenNoteId: false }
  ])('refuses the mandate change %j', changes => {
    expect(() => parseEpochOrder(order(changes))).toThrow(ApiError);
  });

  it('puts no value of the order in the error', () => {
    expect(() => parseEpochOrder(order({ recipient: 'secret' }))).toThrow('recipient is not valid.');
  });
});

it('orderTerms gives the values that the notes must agree with', () => {
  expect(orderTerms(parseEpochOrder(order()))).toEqual({
    sourceAccountId: MANDATE.midenSourceAccount,
    faucetId: MANDATE.midenFaucetId,
    amount: 6000000n,
    reclaimHeight: 1234567
  });
});
