/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { ConfigError, DEFAULT_CALL_RULES, DEFAULT_FEE_TOKENS, DEFAULT_NATIVE_PRICES, parseConfig } from '../src/config';
import { relayerAddress } from '../src/secrets';
import type { Env } from '../src/types';

const ZERO = `0x${'0'.repeat(40)}`;
const CALIBUR = {
  address: `0x${'AB'.repeat(20)}`,
  runtimeHash: `0x${'CD'.repeat(32)}`,
  domainName: 'Calibur',
  domainVersion: '1.0.0'
};
const PARSED_CALIBUR = { ...CALIBUR, address: `0x${'ab'.repeat(20)}`, runtimeHash: `0x${'cd'.repeat(32)}` };
const USDC = `0x${'Aa'.repeat(20)}`;
const FEE_RECIPIENT = `0x${'Fe'.repeat(20)}`;
const TARGET = `0x${'2A'.repeat(20)}`;
const OTHER_TARGET = `0x${'3b'.repeat(20)}`;
const RPC_URL = 'https://rpc.example/key';
/** The USDC of Base: the one default fee token of the chain 8453 (DEFAULT_FEE_TOKENS). */
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const RELAYER_KEY = `0x${'11'.repeat(32)}`;
const RELAYER = relayerAddress({ RELAYER_PRIVATE_KEY: RELAYER_KEY });

/** A chains entry with the native price and one ERC-20 fee token, valid in both gas modes. */
function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { nativePrice: 'ETHUSDT', feeTokens: { [USDC]: 'usd' }, ...overrides };
}

/** RELAY_CONFIG with the Calibur pin, the fee recipient and the chains entries. `top` adds or replaces top fields. */
function relayConfig(chains: Record<string, unknown> = {}, top: Record<string, unknown> = {}): string {
  return JSON.stringify({ calibur: CALIBUR, feeRecipient: FEE_RECIPIENT, chains, ...top });
}

/** The env: the variables, and one `RPC_URL_<chainId>` secret for each served chain. */
function env(
  chains: Record<string, unknown>,
  gasMode = 'sponsor',
  served: readonly string[] = Object.keys(chains),
  top: Record<string, unknown> = {}
): Env {
  const value: Env = { GAS_MODE: gasMode, ALLOWED_ORIGINS: '[]', RELAY_CONFIG: relayConfig(chains, top) };
  for (const chainId of served) Reflect.set(value, `RPC_URL_${chainId}`, RPC_URL);
  return value;
}

function parseError(value: Env): string {
  try {
    parseConfig(value);
  } catch (error) {
    if (error instanceof ConfigError) return error.message;
    throw error;
  }
  throw new Error('The config parsed');
}

describe('parseConfig', () => {
  it('parses the minimal config: one Calibur pin and no RPC URL, so no chain', () => {
    const config = parseConfig({
      GAS_MODE: 'sponsor',
      ALLOWED_ORIGINS: '[]',
      RELAY_CONFIG: JSON.stringify({ calibur: CALIBUR })
    });
    expect(config.gasMode).toBe('sponsor');
    expect(config.allowedOrigins.size).toBe(0);
    expect(config.calibur).toEqual(PARSED_CALIBUR);
    expect(config.feeRecipient).toBeNull();
    expect(config.chains.size).toBe(0);
  });

  it('parses a full config and lower-cases every address and hash', () => {
    const value = env({ '8453': entry({ allowedTargets: [TARGET, OTHER_TARGET] }) }, 'deduct');
    const config = parseConfig({ ...value, ALLOWED_ORIGINS: JSON.stringify(['a://b']) });
    expect(config.gasMode).toBe('deduct');
    expect([...config.allowedOrigins]).toEqual(['a://b']);
    expect(config.feeRecipient).toBe(`0x${'fe'.repeat(20)}`);
    expect(config.chains.get(8453)).toEqual({
      chainId: 8453,
      calibur: PARSED_CALIBUR,
      feeRecipient: `0x${'fe'.repeat(20)}`,
      nativePrice: 'ETHUSDT',
      // The default fee token of the chain first, then the token of the entry.
      feeTokens: new Map([
        [BASE_USDC, 'usd'],
        [`0x${'aa'.repeat(20)}`, 'usd']
      ]),
      allowedTargets: [`0x${'2a'.repeat(20)}`, OTHER_TARGET],
      allowedCalls: null
    });
  });

  it('parses the call rules of an entry, which then has no target list', () => {
    const rule = { targets: [TARGET], selector: '0xCD586579', bytes: [{ at: 4, oneOf: [`0x${'00'.repeat(31)}4D`] }] };
    const parsed = parseConfig(env({ '1': entry({ allowedCalls: [rule] }) }, 'sponsor', ['1', '8453']));
    expect(parsed.chains.get(1)?.allowedTargets).toBeNull();
    expect(parsed.chains.get(1)?.allowedCalls).toEqual([
      {
        targets: [`0x${'2a'.repeat(20)}`],
        selector: '0xcd586579',
        bytes: [{ at: 4, length: 32, oneOf: [`0x${'00'.repeat(31)}4d`] }]
      }
    ]);
    // The entry of chain 1 replaces its default rules. Chain 8453 has no entry, so it takes its default rules.
    expect(parsed.chains.get(8453)?.allowedCalls).toEqual(DEFAULT_CALL_RULES.get(8453));
  });

  it('gives a chain whose entry has allowedTargets no call rule, also when the chain has default rules', () => {
    const parsed = parseConfig(env({ '8453': entry({ allowedTargets: [TARGET] }) }, 'sponsor', ['8453']));
    expect(parsed.chains.get(8453)?.allowedTargets).toEqual([`0x${'2a'.repeat(20)}`]);
    expect(parsed.chains.get(8453)?.allowedCalls).toBeNull();
  });

  it('fails closed: a served chain with no entry and no default rule gets an empty rule list', () => {
    const parsed = parseConfig(env({ '10': entry() }, 'sponsor', ['10', '999']));
    expect(parsed.chains.get(10)?.allowedTargets).toBeNull();
    expect(parsed.chains.get(10)?.allowedCalls).toEqual([]);
    expect(parsed.chains.get(999)?.allowedCalls).toEqual([]);
  });

  it('has default call rules for each chain of the wallet-config documents', () => {
    expect([...DEFAULT_CALL_RULES.keys()].sort((left, right) => left - right)).toEqual([
      1, 137, 4663, 5042, 8453, 42161, 84532, 421614, 5042002, 11155111
    ]);
    for (const rules of DEFAULT_CALL_RULES.values()) expect(rules.length).toBeGreaterThan(0);
  });

  it('serves exactly the chains with an RPC_URL_ secret, in chain id order', () => {
    const config = parseConfig(env({ '1': entry() }, 'sponsor', ['8453', '10', '1']));
    expect([...config.chains.keys()]).toEqual([1, 10, 8453]);
  });

  it('gives every served chain the one Calibur pin and the one fee recipient', () => {
    const config = parseConfig(env({}, 'sponsor', ['1', '8453']));
    for (const chain of config.chains.values()) {
      expect(chain.calibur).toEqual(PARSED_CALIBUR);
      expect(chain.feeRecipient).toBe(`0x${'fe'.repeat(20)}`);
    }
  });

  it('gives a served chain without an entry the default native price and fee tokens, and no target list', () => {
    const parsed = parseConfig(env({ '1': entry({ allowedTargets: [TARGET] }) }, 'sponsor', ['1', '8453', '999']));
    expect(parsed.chains.get(1)?.allowedTargets).toEqual([`0x${'2a'.repeat(20)}`]);
    expect(parsed.chains.get(8453)?.nativePrice).toBe('ETHUSDT');
    expect(parsed.chains.get(8453)?.feeTokens).toEqual(new Map([[BASE_USDC, 'usd']]));
    expect(parsed.chains.get(8453)?.allowedTargets).toBeNull();
    // 999 is not in DEFAULT_NATIVE_PRICES and not in DEFAULT_FEE_TOKENS.
    expect(parsed.chains.get(999)?.nativePrice).toBeNull();
    expect(parsed.chains.get(999)?.feeTokens).toEqual(new Map());
  });

  it('has a valid token address and price symbol for each line of the default fee token table', () => {
    expect(DEFAULT_FEE_TOKENS.size).toBeGreaterThan(0);
    for (const [chainId, tokens] of DEFAULT_FEE_TOKENS) {
      // A chain with a fee token also has a native price, so that `deduct` mode needs no entry for it.
      expect(DEFAULT_NATIVE_PRICES.has(chainId)).toBe(true);
      expect(tokens.size).toBeGreaterThan(0);
      for (const [token, symbol] of tokens) {
        expect(token).toMatch(/^0x[0-9a-f]{40}$/);
        expect(token).not.toBe(`0x${'0'.repeat(40)}`);
        expect(symbol).toMatch(/^(usd|[A-Z0-9]{1,16}(USDT|USDC))$/);
      }
    }
    expect(DEFAULT_FEE_TOKENS.get(8453)?.get(BASE_USDC)).toBe('usd');
  });

  it('lets a feeTokens entry replace the symbol of a default token and keeps its place', () => {
    const value = env({ '8453': { feeTokens: { [USDC]: 'usd', [BASE_USDC]: 'USDCUSDT' } } });
    expect([...(parseConfig(value).chains.get(8453)?.feeTokens ?? [])]).toEqual([
      [BASE_USDC, 'USDCUSDT'],
      [`0x${'aa'.repeat(20)}`, 'usd']
    ]);
  });

  it('pays the fee to the relayer in deduct mode when the config has no feeRecipient', () => {
    const value = env({}, 'deduct', ['8453'], { feeRecipient: undefined });
    const parsed = parseConfig({ ...value, RELAYER_PRIVATE_KEY: RELAYER_KEY });
    expect(parsed.feeRecipient).toBe(RELAYER);
    expect(parsed.chains.get(8453)?.feeRecipient).toBe(RELAYER);
  });

  it('keeps a configured feeRecipient in deduct mode, and names none in sponsor mode without one', () => {
    const configured = parseConfig({ ...env({}, 'deduct', ['8453']), RELAYER_PRIVATE_KEY: RELAYER_KEY });
    expect(configured.feeRecipient).toBe(`0x${'fe'.repeat(20)}`);
    const sponsor = env({}, 'sponsor', ['8453'], { feeRecipient: undefined });
    expect(parseConfig({ ...sponsor, RELAYER_PRIVATE_KEY: RELAYER_KEY }).feeRecipient).toBeNull();
  });

  it('has a valid price symbol for each chain of the default table', () => {
    expect(DEFAULT_NATIVE_PRICES.size).toBeGreaterThan(0);
    for (const [chainId, symbol] of DEFAULT_NATIVE_PRICES) {
      expect(Number.isSafeInteger(chainId) && chainId > 0).toBe(true);
      expect(symbol).toMatch(/^(usd|[A-Z0-9]{1,16}(USDT|USDC))$/);
    }
    expect(DEFAULT_NATIVE_PRICES.get(8453)).toBe('ETHUSDT');
    expect(DEFAULT_NATIVE_PRICES.get(137)).toBe('POLUSDT');
    // The native coin of Arc is USDC.
    expect(DEFAULT_NATIVE_PRICES.get(5042)).toBe('usd');
  });

  it('lets the nativePrice of an entry replace the default of the chain', () => {
    const parsed = parseConfig(env({ '8453': { nativePrice: 'usd' } }, 'deduct'));
    expect(parsed.chains.get(8453)?.nativePrice).toBe('usd');
  });

  it('accepts a known chain in deduct mode without an entry and with an empty entry', () => {
    const parsed = parseConfig(env({ '137': {} }, 'deduct', ['137', '8453']));
    expect(parsed.chains.get(137)?.nativePrice).toBe('POLUSDT');
    expect(parsed.chains.get(8453)?.nativePrice).toBe('ETHUSDT');
    expect(parsed.chains.get(8453)?.feeTokens).toEqual(new Map([[BASE_USDC, 'usd']]));
  });

  it('checks the entry of a chain without an RPC URL, but does not serve that chain', () => {
    expect(parseConfig(env({ '1': entry(), '10': entry() }, 'deduct', ['1'])).chains.has(10)).toBe(false);
    expect(parseError(env({ '10': entry({ feeTokens: [] }) }, 'sponsor', []))).toBe(
      'RELAY_CONFIG.chains.10.feeTokens must be an object.'
    );
  });

  it('keeps the fee tokens in config order', () => {
    const other = `0x${'bb'.repeat(20)}`;
    // 999 has no default fee token.
    const value = env({ '999': entry({ feeTokens: { [other]: 'BTCUSDT', [USDC]: 'usd' } }) });
    const parsed = parseConfig(value).chains.get(999);
    expect([...(parsed?.feeTokens ?? [])]).toEqual([
      [other, 'BTCUSDT'],
      [`0x${'aa'.repeat(20)}`, 'usd']
    ]);
  });

  it('accepts a sponsor config without a fee recipient and without chains', () => {
    // 999 is not in the default tables, so it shows the values of a config without chains.
    const value = env({}, 'sponsor', ['999'], { feeRecipient: undefined, chains: undefined });
    expect(value.RELAY_CONFIG).toBe(JSON.stringify({ calibur: CALIBUR }));
    const parsed = parseConfig(value).chains.get(999);
    expect(parsed?.feeRecipient).toBeNull();
    expect(parsed?.nativePrice).toBeNull();
    expect(parsed?.feeTokens).toEqual(new Map());
    expect(parsed?.allowedTargets).toBeNull();
  });

  it('accepts an empty entry and an empty feeTokens object in sponsor mode', () => {
    expect(parseConfig(env({ '999': {} })).chains.get(999)?.feeTokens.size).toBe(0);
    expect(parseConfig(env({ '999': entry({ feeTokens: {} }) })).chains.get(999)?.feeTokens.size).toBe(0);
  });

  it('accepts a deduct entry with only nativePrice: the native coin is then the only fee token', () => {
    // 999 has no default fee token.
    const parsed = parseConfig(env({ '999': { nativePrice: 'usd' } }, 'deduct')).chains.get(999);
    expect(parsed?.nativePrice).toBe('usd');
    expect(parsed?.feeTokens.size).toBe(0);
  });

  it.each(['usd', 'ETHUSDT', 'ETHUSDC', 'POLUSDT', 'AUSDT', 'ABCDEFGHIJKLMNOPUSDT'])(
    'accepts the price symbol %s',
    symbol => {
      const parsed = parseConfig(env({ '1': entry({ nativePrice: symbol, feeTokens: { [USDC]: symbol } }) }));
      expect(parsed.chains.get(1)?.nativePrice).toBe(symbol);
      expect(parsed.chains.get(1)?.feeTokens.get(`0x${'aa'.repeat(20)}`)).toBe(symbol);
    }
  );

  it.each([
    ['GAS_MODE absent', { ALLOWED_ORIGINS: '[]', RELAY_CONFIG: relayConfig() }, 'GAS_MODE must be sponsor or deduct.'],
    ['GAS_MODE in upper case', env({}, 'SPONSOR'), 'GAS_MODE must be sponsor or deduct.'],
    [
      'ALLOWED_ORIGINS with a wildcard',
      { ...env({}), ALLOWED_ORIGINS: '["*"]' },
      'ALLOWED_ORIGINS must hold exact origins.'
    ],
    ['ALLOWED_ORIGINS not JSON', { ...env({}), ALLOWED_ORIGINS: 'a://b' }, 'ALLOWED_ORIGINS must be JSON.'],
    ['ALLOWED_ORIGINS an object', { ...env({}), ALLOWED_ORIGINS: '{}' }, 'ALLOWED_ORIGINS must be a JSON array.'],
    ['RELAY_CONFIG absent', { GAS_MODE: 'sponsor' }, 'RELAY_CONFIG must be JSON.'],
    ['RELAY_CONFIG not JSON', { ...env({}), RELAY_CONFIG: '{' }, 'RELAY_CONFIG must be JSON.'],
    ['RELAY_CONFIG an array', { ...env({}), RELAY_CONFIG: '[]' }, 'RELAY_CONFIG must be an object.'],
    ['RELAY_CONFIG without calibur', { ...env({}), RELAY_CONFIG: '{}' }, 'RELAY_CONFIG.calibur is missing.'],
    ['the old shape: only chains', { ...env({}), RELAY_CONFIG: '{"chains":{}}' }, 'RELAY_CONFIG.calibur is missing.'],
    ['an unknown top field', env({}, 'sponsor', [], { x: 1 }), 'RELAY_CONFIG.x is not a known field.'],
    ['chains an array', env({}, 'sponsor', [], { chains: [] }), 'RELAY_CONFIG.chains must be an object.'],
    ['chains null', env({}, 'sponsor', [], { chains: null }), 'RELAY_CONFIG.chains must be an object.'],
    [
      'a calibur that is not an object',
      env({}, 'sponsor', [], { calibur: 'Calibur' }),
      'RELAY_CONFIG.calibur must be an object.'
    ],
    [
      'a short calibur address',
      env({}, 'sponsor', [], { calibur: { ...CALIBUR, address: '0x12' } }),
      'RELAY_CONFIG.calibur.address must be a 20-byte hex address.'
    ],
    [
      'a zero calibur address',
      env({}, 'sponsor', [], { calibur: { ...CALIBUR, address: ZERO } }),
      'RELAY_CONFIG.calibur.address must not be the zero address.'
    ],
    [
      'a short runtimeHash',
      env({}, 'sponsor', [], { calibur: { ...CALIBUR, runtimeHash: `0x${'1'.repeat(63)}` } }),
      'RELAY_CONFIG.calibur.runtimeHash must be a 32-byte hex hash.'
    ],
    [
      'an empty domainName',
      env({}, 'sponsor', [], { calibur: { ...CALIBUR, domainName: '' } }),
      'RELAY_CONFIG.calibur.domainName must be a non-empty string.'
    ],
    [
      'a numeric domainVersion',
      env({}, 'sponsor', [], { calibur: { ...CALIBUR, domainVersion: 1 } }),
      'RELAY_CONFIG.calibur.domainVersion must be a non-empty string.'
    ],
    [
      'a calibur without domainVersion',
      env({}, 'sponsor', [], { calibur: { ...CALIBUR, domainVersion: undefined } }),
      'RELAY_CONFIG.calibur.domainVersion is missing.'
    ],
    [
      'an unknown calibur field',
      env({}, 'sponsor', [], { calibur: { ...CALIBUR, salt: '0x' } }),
      'RELAY_CONFIG.calibur.salt is not a known field.'
    ],
    [
      'a zero feeRecipient',
      env({}, 'sponsor', [], { feeRecipient: ZERO }),
      'RELAY_CONFIG.feeRecipient must not be the zero address.'
    ],
    [
      'a null feeRecipient',
      env({}, 'sponsor', [], { feeRecipient: null }),
      'RELAY_CONFIG.feeRecipient must be a 20-byte hex address.'
    ]
  ])('refuses %s', (_name, value, message) => {
    expect(parseError(value)).toBe(message);
  });

  it.each(['0', '01', '-1', '1.5', 'base', '9007199254740992'])('refuses the chain id key %s', key => {
    expect(parseError(env({ [key]: entry() }, 'sponsor', []))).toBe(
      `RELAY_CONFIG.chains.${key} must have a positive decimal chain id key.`
    );
  });

  it.each(['0', '01', 'base', '', '9007199254740992'])('refuses the secret RPC_URL_%s', suffix => {
    expect(parseError(env({}, 'sponsor', [suffix]))).toBe(
      'Each RPC_URL_ secret must end in a positive decimal chain id.'
    );
  });

  it('names no RPC URL and no secret key in a message', () => {
    const value = env({});
    Reflect.set(value, 'RPC_URL_hidden', 'https://rpc.example/apikey');
    const message = parseError(value);
    expect(message).not.toContain('hidden');
    expect(message).not.toContain('apikey');
  });

  const at = 'RELAY_CONFIG.chains.1';
  it.each([
    ['an entry that is not an object', [], `${at} must be an object.`],
    ['an unknown entry field', entry({ rpcUrl: 'https://x' }), `${at}.rpcUrl is not a known field.`],
    ['the old tokens field', entry({ tokens: {} }), `${at}.tokens is not a known field.`],
    ['the old per-chain calibur', entry({ calibur: CALIBUR }), `${at}.calibur is not a known field.`],
    [
      'the old per-chain feeRecipient',
      entry({ feeRecipient: FEE_RECIPIENT }),
      `${at}.feeRecipient is not a known field.`
    ],
    ['the old fees field', entry({ fees: { [USDC]: '100000' } }), `${at}.fees is not a known field.`],
    ['feeTokens an array', entry({ feeTokens: [] }), `${at}.feeTokens must be an object.`],
    ['feeTokens null', entry({ feeTokens: null }), `${at}.feeTokens must be an object.`],
    [
      'a fee token key that is not an address',
      entry({ feeTokens: { usdc: 'usd' } }),
      `${at}.feeTokens.usdc must be a 20-byte hex address.`
    ],
    [
      'the zero address as a fee token: the native coin is always one',
      entry({ feeTokens: { [ZERO]: 'usd' } }),
      `${at}.feeTokens.${ZERO} must not be the zero address.`
    ],
    [
      'a fee token repeated in another case',
      entry({ feeTokens: { [USDC]: 'usd', [USDC.toLowerCase()]: 'usd' } }),
      `${at}.feeTokens.${USDC.toLowerCase()} repeats a token address.`
    ],
    ...[
      'USD',
      'Usd',
      'ethusdt',
      'ETH',
      'ETHBTC',
      'A1B2C',
      'ABCDEFGHIJKLMNOPQRST',
      'ETHUSDTETHUSDTETHUSDT',
      'ETH-USDT',
      'ETH USDT',
      ''
    ].map((symbol): [string, Record<string, unknown>, string] => [
      `the fee token symbol "${symbol}"`,
      entry({ feeTokens: { [USDC]: symbol } }),
      `${at}.feeTokens.${USDC} must be "usd" or a market symbol ending in USDT or USDC (5 to 20 characters A-Z and 0-9).`
    ]),
    [
      'a numeric fee token symbol',
      entry({ feeTokens: { [USDC]: 1 } }),
      `${at}.feeTokens.${USDC} must be "usd" or a market symbol ending in USDT or USDC (5 to 20 characters A-Z and 0-9).`
    ],
    [
      'a numeric nativePrice',
      entry({ nativePrice: 2000 }),
      `${at}.nativePrice must be "usd" or a market symbol ending in USDT or USDC (5 to 20 characters A-Z and 0-9).`
    ],
    [
      'a null nativePrice',
      entry({ nativePrice: null }),
      `${at}.nativePrice must be "usd" or a market symbol ending in USDT or USDC (5 to 20 characters A-Z and 0-9).`
    ],
    [
      'a lower-case nativePrice',
      entry({ nativePrice: 'ethusdt' }),
      `${at}.nativePrice must be "usd" or a market symbol ending in USDT or USDC (5 to 20 characters A-Z and 0-9).`
    ],
    ...['ETHBTC', 'A1B2C', 'ABCDEFGHIJKLMNOPQRST'].map((symbol): [string, Record<string, unknown>, string] => [
      `the nativePrice "${symbol}", not a USD market`,
      entry({ nativePrice: symbol }),
      `${at}.nativePrice must be "usd" or a market symbol ending in USDT or USDC (5 to 20 characters A-Z and 0-9).`
    ]),
    ['allowedTargets an object', entry({ allowedTargets: {} }), `${at}.allowedTargets must be a non-empty array.`],
    ['allowedTargets null', entry({ allowedTargets: null }), `${at}.allowedTargets must be a non-empty array.`],
    ['an empty allowedTargets', entry({ allowedTargets: [] }), `${at}.allowedTargets must be a non-empty array.`],
    [
      'a target that is not an address',
      entry({ allowedTargets: [TARGET, '0x12'] }),
      `${at}.allowedTargets.1 must be a 20-byte hex address.`
    ],
    [
      'the zero address as a target',
      entry({ allowedTargets: [ZERO] }),
      `${at}.allowedTargets.0 must not be the zero address.`
    ],
    [
      'a target repeated in another case',
      entry({ allowedTargets: [TARGET, TARGET.toLowerCase()] }),
      `${at}.allowedTargets.1 repeats a target address.`
    ],
    ['empty allowedCalls', entry({ allowedCalls: [] }), `${at}.allowedCalls must be a non-empty array.`],
    [
      'a call rule without a selector',
      entry({ allowedCalls: [{ targets: [TARGET] }] }),
      `${at}.allowedCalls.0.selector is missing.`
    ],
    [
      'allowedCalls together with allowedTargets',
      entry({ allowedTargets: [TARGET], allowedCalls: [{ targets: [TARGET], selector: '0xcd586579' }] }),
      `${at}.allowedCalls must not be set together with allowedTargets.`
    ]
  ])('refuses %s', (_name, value, message) => {
    expect(parseError(env({ '1': value }))).toBe(message);
  });

  describe('GAS_MODE deduct', () => {
    it.each([
      [
        'a config without feeRecipient',
        env({ '1': entry() }, 'deduct', ['1'], { feeRecipient: undefined }),
        'RELAY_CONFIG.feeRecipient is required when GAS_MODE is deduct.'
      ],
      [
        'a config without feeRecipient and without a served chain',
        env({}, 'deduct', [], { feeRecipient: undefined }),
        'RELAY_CONFIG.feeRecipient is required when GAS_MODE is deduct.'
      ],
      // 999 is not in DEFAULT_NATIVE_PRICES, so it needs its own nativePrice.
      [
        'a served chain that the default table does not have, without nativePrice',
        env({ '999': entry({ nativePrice: undefined }) }, 'deduct'),
        'RELAY_CONFIG.chains.999.nativePrice is required when GAS_MODE is deduct.'
      ],
      [
        'a served chain that the default table does not have, with an empty entry',
        env({ '999': {} }, 'deduct'),
        'RELAY_CONFIG.chains.999.nativePrice is required when GAS_MODE is deduct.'
      ],
      [
        'a served chain that the default table does not have, without an entry',
        env({ '8453': entry() }, 'deduct', ['8453', '999']),
        'RELAY_CONFIG.chains.999.nativePrice is required when GAS_MODE is deduct.'
      ]
    ])('refuses %s', (_name, value, message) => {
      expect(parseError(value)).toBe(message);
    });

    it('accepts the same chains in sponsor mode', () => {
      const value = env({ '999': entry({ nativePrice: undefined }) }, 'sponsor', ['999', '8453'], {
        feeRecipient: undefined
      });
      expect(parseConfig(value).chains.size).toBe(2);
    });
  });
});
