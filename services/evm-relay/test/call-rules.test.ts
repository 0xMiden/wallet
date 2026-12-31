/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { encodeFunctionData, erc20Abi, numberToHex, pad, parseAbi, toFunctionSelector, type Hex } from 'viem';

import { isAllowedCall, parseCallRules, targetsOf, type CallRule } from '../src/call-rules';
import { ParseError } from '../src/parse';

const USDC: Hex = `0x${'aa'.repeat(20)}`;
const OTHER_TOKEN: Hex = `0x${'bb'.repeat(20)}`;
const BRIDGE: Hex = `0x${'2a'.repeat(20)}`;
const STRANGER: Hex = `0x${'5c'.repeat(20)}`;
/** The network id of Miden on the bridge of the tests. */
const MIDEN_NETWORK = 77;

const BRIDGE_SIGNATURE =
  'function bridgeAsset(uint32 destinationNetwork,address destinationAddress,uint256 amount,address token,bool forceUpdateGlobalExitRoot,bytes permitData)';
const BRIDGE_ABI = parseAbi([BRIDGE_SIGNATURE]);

/** A 32-byte calldata word that holds an address. */
function addressWord(value: Hex): Hex {
  return pad(value, { size: 32 });
}

/**
 * The rules of a bridge to Miden, as a config writes them: an approval of a known token for the bridge only, and
 * `bridgeAsset` of a known token (or the native coin) to the Miden network only. The token is the fourth argument, so
 * its word is at 4 + 3 * 32.
 */
const RULES_JSON = [
  {
    targets: [USDC],
    selector: toFunctionSelector('approve(address,uint256)'),
    bytes: [{ at: 4, oneOf: [addressWord(BRIDGE)] }]
  },
  {
    targets: [BRIDGE],
    selector: toFunctionSelector(BRIDGE_SIGNATURE),
    bytes: [
      { at: 4, oneOf: [numberToHex(MIDEN_NETWORK, { size: 32 })] },
      { at: 100, oneOf: [addressWord(USDC), numberToHex(0, { size: 32 })] }
    ]
  }
];

function rulesOf(value: unknown): CallRule[] {
  const rules = parseCallRules(value, 'allowedCalls');
  if (rules === null) throw new Error('The rules are absent');
  return rules;
}

const RULES = rulesOf(RULES_JSON);

function approve(spender: Hex, token: Hex = USDC): { to: Hex; data: Hex } {
  return {
    to: token,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, 2_000_000n] })
  };
}

function bridgeAsset(network: number, token: Hex = USDC, to: Hex = BRIDGE): { to: Hex; data: Hex } {
  const data = encodeFunctionData({
    abi: BRIDGE_ABI,
    functionName: 'bridgeAsset',
    args: [network, STRANGER, 2_000_000n, token, true, '0x']
  });
  return { to, data };
}

function parseError(value: unknown): string {
  try {
    parseCallRules(value, 'allowedCalls');
  } catch (error) {
    if (error instanceof ParseError) return error.message;
    throw error;
  }
  throw new Error('The rules parsed');
}

describe('isAllowedCall', () => {
  it.each([
    ['an approval of the token for the bridge', approve(BRIDGE)],
    ['a bridge of the token to Miden', bridgeAsset(MIDEN_NETWORK)],
    ['a bridge of the native coin to Miden', bridgeAsset(MIDEN_NETWORK, `0x${'0'.repeat(40)}`)],
    ['a target in another case', { ...approve(BRIDGE), to: `0x${'AA'.repeat(20)}` }],
    [
      'calldata in another case',
      { to: BRIDGE, data: bridgeAsset(MIDEN_NETWORK).data.toUpperCase().replace('0X', '0x') }
    ]
  ])('allows %s', (_name, call) => {
    expect(isAllowedCall(RULES, call)).toBe(true);
  });

  it.each([
    ['a bridge to another network', bridgeAsset(MIDEN_NETWORK + 1)],
    ['a bridge of a token that the rule does not name', bridgeAsset(MIDEN_NETWORK, OTHER_TOKEN)],
    ['a bridge call to another contract', bridgeAsset(MIDEN_NETWORK, USDC, STRANGER)],
    ['an approval for another spender', approve(STRANGER)],
    ['an approval on a token that the rule does not name', approve(BRIDGE, OTHER_TOKEN)],
    [
      'a token transfer',
      { to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [STRANGER, 1n] }) }
    ],
    ['a call with no calldata', { to: BRIDGE, data: '0x' }],
    ['a call with only the selector', { to: BRIDGE, data: toFunctionSelector(BRIDGE_SIGNATURE) }],
    ['calldata that ends in a ruled word', { to: BRIDGE, data: bridgeAsset(MIDEN_NETWORK).data.slice(0, 2 + 2 * 130) }]
  ])('refuses %s', (_name, call) => {
    expect(isAllowedCall(RULES, call)).toBe(false);
  });

  it('allows any calldata after the selector when the rule has no byte rule', () => {
    const rules = rulesOf([{ targets: [BRIDGE], selector: '0xCAFE0001' }]);
    expect(isAllowedCall(rules, { to: BRIDGE, data: '0xcafe0001deadbeef' })).toBe(true);
    expect(isAllowedCall(rules, { to: BRIDGE, data: '0xcafe0001' })).toBe(true);
    expect(isAllowedCall(rules, { to: BRIDGE, data: '0xcafe0002deadbeef' })).toBe(false);
  });

  it('compares a value of any length at any byte offset', () => {
    const rules = rulesOf([
      { targets: [BRIDGE], selector: '0xcafe0001', bytes: [{ at: 5, oneOf: ['0xbeef', '0x0102'] }] }
    ]);
    expect(isAllowedCall(rules, { to: BRIDGE, data: '0xcafe0001debeef' })).toBe(true);
    expect(isAllowedCall(rules, { to: BRIDGE, data: '0xcafe0001000102ff' })).toBe(true);
    expect(isAllowedCall(rules, { to: BRIDGE, data: '0xcafe0001beef00' })).toBe(false);
    expect(isAllowedCall(rules, { to: BRIDGE, data: '0xcafe0001debe' })).toBe(false);
  });
});

describe('parseCallRules', () => {
  it('returns null for an absent list', () => {
    expect(parseCallRules(undefined, 'allowedCalls')).toBeNull();
  });

  it('lower-cases the targets, the selector and the values, and keeps the length of the values', () => {
    const rules = rulesOf([
      { targets: [`0x${'2A'.repeat(20)}`], selector: '0xCD586579', bytes: [{ at: 4, oneOf: ['0xAB', '0xCD'] }] }
    ]);
    expect(rules).toEqual([
      { targets: [BRIDGE], selector: '0xcd586579', bytes: [{ at: 4, length: 1, oneOf: ['0xab', '0xcd'] }] }
    ]);
  });

  it('gives the distinct targets of the rules in rule order', () => {
    expect(targetsOf(RULES)).toEqual([USDC, BRIDGE]);
    const repeated = rulesOf([
      { targets: [BRIDGE, USDC], selector: '0x00000001' },
      { targets: [USDC, STRANGER], selector: '0x00000002' }
    ]);
    expect(targetsOf(repeated)).toEqual([BRIDGE, USDC, STRANGER]);
  });

  const rule = (extra: Record<string, unknown>) => [{ targets: [BRIDGE], selector: '0xcafe0001', ...extra }];
  it.each([
    ['an object', {}, 'allowedCalls must be a non-empty array.'],
    ['null', null, 'allowedCalls must be a non-empty array.'],
    ['an empty list', [], 'allowedCalls must be a non-empty array.'],
    ['a rule that is not an object', ['0xcafe0001'], 'allowedCalls.0 must be an object.'],
    ['a rule without targets', [{ selector: '0xcafe0001' }], 'allowedCalls.0.targets is missing.'],
    ['a rule without a selector', [{ targets: [BRIDGE] }], 'allowedCalls.0.selector is missing.'],
    ['an unknown field', rule({ value: '0' }), 'allowedCalls.0.value is not a known field.'],
    ['empty targets', rule({ targets: [] }), 'allowedCalls.0.targets must be a non-empty array.'],
    [
      'a target that is not an address',
      rule({ targets: ['0x12'] }),
      'allowedCalls.0.targets.0 must be a 20-byte hex address.'
    ],
    [
      'the zero address as a target',
      rule({ targets: [`0x${'0'.repeat(40)}`] }),
      'allowedCalls.0.targets.0 must not be the zero address.'
    ],
    [
      'a target repeated in another case',
      rule({ targets: [BRIDGE, BRIDGE.toUpperCase().replace('0X', '0x')] }),
      'allowedCalls.0.targets.1 repeats a target address.'
    ],
    ['a selector of 3 bytes', rule({ selector: '0xcafe00' }), 'allowedCalls.0.selector must be 4 bytes of hex.'],
    ['a selector of 5 bytes', rule({ selector: '0xcafe000102' }), 'allowedCalls.0.selector must be 4 bytes of hex.'],
    ['empty bytes', rule({ bytes: [] }), 'allowedCalls.0.bytes must be a non-empty array.'],
    ['bytes that are not a list', rule({ bytes: {} }), 'allowedCalls.0.bytes must be a non-empty array.'],
    ['a byte rule without at', rule({ bytes: [{ oneOf: ['0x01'] }] }), 'allowedCalls.0.bytes.0.at is missing.'],
    [
      'a byte rule inside the selector',
      rule({ bytes: [{ at: 3, oneOf: ['0x01'] }] }),
      'allowedCalls.0.bytes.0.at must be an integer of at least 4.'
    ],
    [
      'a byte offset that is not an integer',
      rule({ bytes: [{ at: 4.5, oneOf: ['0x01'] }] }),
      'allowedCalls.0.bytes.0.at must be an integer of at least 4.'
    ],
    ['empty oneOf', rule({ bytes: [{ at: 4, oneOf: [] }] }), 'allowedCalls.0.bytes.0.oneOf must be a non-empty array.'],
    [
      'a value that is not hex',
      rule({ bytes: [{ at: 4, oneOf: ['0x0g'] }] }),
      'allowedCalls.0.bytes.0.oneOf.0 must be hex bytes.'
    ],
    [
      'a value of no bytes',
      rule({ bytes: [{ at: 4, oneOf: ['0x'] }] }),
      'allowedCalls.0.bytes.0.oneOf.0 must be 1 to 1024 bytes of hex.'
    ],
    [
      'a value of more than 1024 bytes',
      rule({ bytes: [{ at: 4, oneOf: [`0x${'00'.repeat(1025)}`] }] }),
      'allowedCalls.0.bytes.0.oneOf.0 must be 1 to 1024 bytes of hex.'
    ],
    [
      'values of two lengths',
      rule({ bytes: [{ at: 4, oneOf: ['0x0102', '0x01'] }] }),
      'allowedCalls.0.bytes.0.oneOf.1 must have the length of the first value.'
    ],
    [
      'a value repeated in another case',
      rule({ bytes: [{ at: 4, oneOf: ['0xab', '0xAB'] }] }),
      'allowedCalls.0.bytes.0.oneOf.1 repeats a value.'
    ]
  ])('refuses %s', (_name, value, message) => {
    expect(parseError(value)).toBe(message);
  });
});
