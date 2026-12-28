/**
 * @jest-environment node
 */
import { encodeFunctionData, erc20Abi, zeroAddress, type Address } from 'viem';

import { RELAY_NONCE_KEY, STANDARD_NONCE_KEY, batchNonceOf, CALIBUR_ABI, encodeExecution } from 'lib/evm-relay/batch';
import type { RelayChainConfig } from 'lib/remote-config/schema';

import {
  MAX_SHIELD_CALLS,
  MAX_SHIELD_QUOTE_CALLS,
  ShieldSignRuleError,
  planShieldEvmSignature,
  validateShieldPersonalMessage,
  validateShieldTypedData
} from './sign-rules';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const EXECUTOR: Address = '0x2222222222222222222222222222222222222222';
const CALIBUR: Address = '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00';
const USDC_BASE: Address = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const DEX_ROUTER: Address = '0x3333333333333333333333333333333333333333';
const NOW = 1_800_000_000;

const CHAIN_CONFIG: RelayChainConfig = {
  key: 'base',
  chainId: 8453,
  executor: EXECUTOR,
  calibur: {
    address: CALIBUR,
    runtimeHash: '0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4',
    domainName: 'Calibur',
    domainVersion: '1.0.0'
  },
  maxFeeMicroUsd: 500_000
};

const VALID_SALT = `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as const;
const VALID_CALL = {
  to: DEX_ROUTER,
  value: '100000000000000', // 0.0001 ETH inner value is allowed
  data: '0xabcdef01'
};

describe('shield-key signing rules', () => {
  it('plans valid authorization and 1..16-call batches with nonceKey 0n or RELAY_NONCE_KEY', () => {
    const auth = planShieldEvmSignature(
      { op: 'authorization', chainId: 8453, nonce: 0 },
      { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
    );
    expect(auth.op).toBe('authorization');

    const batchZeroKey = planShieldEvmSignature(
      {
        op: 'batch',
        chainId: 8453,
        calls: Array.from({ length: MAX_SHIELD_CALLS }, () => VALID_CALL),
        batchNonce: batchNonceOf(3n, STANDARD_NONCE_KEY).toString(),
        salt: VALID_SALT,
        deadline: NOW + 600
      },
      { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
    );
    expect(batchZeroKey.op).toBe('batch');

    const batchRelayKey = planShieldEvmSignature(
      {
        op: 'batch',
        chainId: 8453,
        calls: [
          {
            to: USDC_BASE,
            value: '0',
            data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEX_ROUTER, 100n] })
          }
        ],
        batchNonce: batchNonceOf(0n, RELAY_NONCE_KEY).toString(),
        salt: VALID_SALT,
        deadline: NOW + 600
      },
      { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
    );
    expect(batchRelayKey.op).toBe('batch');
    expect(MAX_SHIELD_QUOTE_CALLS).toBe(15);
  });

  it('rejects self-calls, zeroAddress targets, >16 calls, and Calibur execute nested calls', () => {
    expect(() =>
      planShieldEvmSignature(
        {
          op: 'batch',
          chainId: 8453,
          calls: [{ to: BURNER, value: '0', data: '0x' }],
          batchNonce: '0',
          salt: VALID_SALT,
          deadline: NOW + 600
        },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      )
    ).toThrow(ShieldSignRuleError);

    expect(() =>
      planShieldEvmSignature(
        {
          op: 'batch',
          chainId: 8453,
          calls: [{ to: zeroAddress, value: '0', data: '0x' }],
          batchNonce: '0',
          salt: VALID_SALT,
          deadline: NOW + 600
        },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      )
    ).toThrow(ShieldSignRuleError);

    expect(() =>
      planShieldEvmSignature(
        {
          op: 'batch',
          chainId: 8453,
          calls: Array.from({ length: MAX_SHIELD_CALLS + 1 }, () => VALID_CALL),
          batchNonce: '0',
          salt: VALID_SALT,
          deadline: NOW + 600
        },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      )
    ).toThrow(ShieldSignRuleError);

    const nestedCaliburData = encodeExecution(
      {
        chainId: 8453,
        evmAddress: BURNER,
        executor: EXECUTOR,
        batchNonce: 0n,
        salt: VALID_SALT,
        deadline: BigInt(NOW + 600)
      },
      [],
      `0x${'11'.repeat(65)}`
    );
    expect(() =>
      planShieldEvmSignature(
        {
          op: 'batch',
          chainId: 8453,
          calls: [{ to: CALIBUR, value: '0', data: nestedCaliburData }],
          batchNonce: '0',
          salt: VALID_SALT,
          deadline: NOW + 600
        },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      )
    ).toThrow(ShieldSignRuleError);
    // Also reject nested Calibur execute calldata selector even when `to` is not the pinned Calibur address.
    expect(() =>
      planShieldEvmSignature(
        {
          op: 'batch',
          chainId: 8453,
          calls: [{ to: DEX_ROUTER, value: '0', data: nestedCaliburData }],
          batchNonce: '0',
          salt: VALID_SALT,
          deadline: NOW + 600
        },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      )
    ).toThrow('Refused nested Calibur execution call');
    expect(CALIBUR_ABI.length).toBeGreaterThan(0);
  });

  it('rejects 0x05 EIP-7702 bytes and SIWE domain/URI mismatches in personal_sign', () => {
    expect(() => validateShieldPersonalMessage('0x05abcdef', 'https://app.uniswap.org')).toThrow(ShieldSignRuleError);

    const rawBytesWith05 = Buffer.from([0x05, 0x01, 0x02]).toString('hex');
    expect(() => validateShieldPersonalMessage(`0x${rawBytesWith05}`, 'https://app.uniswap.org')).toThrow(
      ShieldSignRuleError
    );

    const matchingSiwe =
      'app.uniswap.org wants you to sign in with your Ethereum account:\n' +
      `${BURNER}\n\n` +
      'URI: https://app.uniswap.org/swap\n' +
      'Version: 1\n' +
      'Chain ID: 8453\n' +
      'Nonce: abc12345';
    expect(() => validateShieldPersonalMessage(matchingSiwe, 'https://app.uniswap.org')).not.toThrow();

    const mismatchedDomainSiwe = matchingSiwe.replace('app.uniswap.org wants', 'evil.phishing.org wants');
    expect(() => validateShieldPersonalMessage(mismatchedDomainSiwe, 'https://app.uniswap.org')).toThrow(
      ShieldSignRuleError
    );

    const mismatchedUriSiwe = matchingSiwe.replace('URI: https://app.uniswap.org/swap', 'URI: https://evil.org/drain');
    expect(() => validateShieldPersonalMessage(mismatchedUriSiwe, 'https://app.uniswap.org')).toThrow(
      ShieldSignRuleError
    );

    const crlfMatchingSiwe = matchingSiwe.replace(/\n/g, '\r\n');
    expect(() => validateShieldPersonalMessage(crlfMatchingSiwe, 'https://app.uniswap.org')).not.toThrow();

    const crlfMismatchedUriSiwe = mismatchedUriSiwe.replace(/\n/g, '\r\n');
    expect(() => validateShieldPersonalMessage(crlfMismatchedUriSiwe, 'https://app.uniswap.org')).toThrow(
      ShieldSignRuleError
    );

    const crMismatchedDomainSiwe = mismatchedDomainSiwe.replace(/\n/g, '\r');
    expect(() => validateShieldPersonalMessage(crMismatchedDomainSiwe, 'https://app.uniswap.org')).toThrow(
      ShieldSignRuleError
    );

    const duplicateUriSiwe = `${matchingSiwe}\nURI: https://evil.org/drain`;
    expect(() => validateShieldPersonalMessage(duplicateUriSiwe, 'https://app.uniswap.org')).toThrow(
      ShieldSignRuleError
    );

    const missingUriSiwe = matchingSiwe.replace('\nURI: https://app.uniswap.org/swap', '');
    expect(() => validateShieldPersonalMessage(missingUriSiwe, 'https://app.uniswap.org')).toThrow(ShieldSignRuleError);

    expect(() => validateShieldPersonalMessage(matchingSiwe, 'not-a-valid-origin')).toThrow(ShieldSignRuleError);
    expect(() => validateShieldPersonalMessage(matchingSiwe, 'about:blank')).toThrow(ShieldSignRuleError);
    expect(() => validateShieldPersonalMessage(matchingSiwe, 'file://localhost/tmp')).toThrow(ShieldSignRuleError);
    expect(() => validateShieldPersonalMessage(matchingSiwe, 'http://example.com')).toThrow(ShieldSignRuleError);
    expect(() => validateShieldPersonalMessage(123, 'https://app.uniswap.org')).toThrow(ShieldSignRuleError);

    const loopbackSiwe = matchingSiwe
      .replace('app.uniswap.org wants', 'localhost:3100 wants')
      .replace('https://app.uniswap.org/swap', 'http://localhost:3100/swap');
    expect(() => validateShieldPersonalMessage(loopbackSiwe, 'http://localhost:3100')).not.toThrow();
    expect(() => validateShieldPersonalMessage('Sign plain message', 'https://app.uniswap.org')).not.toThrow();
  });

  it('rejects Calibur SignedBatchedCall and arbitrary root-key delegation domains in eth_signTypedData_v4', () => {
    expect(() =>
      validateShieldTypedData(
        {
          domain: {
            name: 'Calibur',
            version: '1.0.0',
            chainId: 8453,
            verifyingContract: BURNER
          },
          types: {
            SignedBatchedCall: [{ name: 'nonce', type: 'uint256' }]
          },
          primaryType: 'SignedBatchedCall',
          message: { nonce: '0' }
        },
        BURNER,
        8453
      )
    ).toThrow(ShieldSignRuleError);

    expect(() =>
      validateShieldTypedData(
        {
          domain: {
            name: 'Permit2',
            version: '1',
            chainId: 8453,
            verifyingContract: '0x000000000022d473030f116ddee9f6b43ac78ba3'
          },
          types: {
            PermitSingle: [{ name: 'spender', type: 'address' }]
          },
          primaryType: 'PermitSingle',
          message: { spender: DEX_ROUTER }
        },
        BURNER,
        8453
      )
    ).not.toThrow();

    expect(() =>
      validateShieldTypedData(
        {
          domain: { name: 'Permit2', chainId: 1 },
          types: { PermitSingle: [{ name: 'spender', type: 'address' }] },
          primaryType: 'PermitSingle',
          message: { spender: DEX_ROUTER }
        },
        BURNER,
        8453
      )
    ).toThrow(ShieldSignRuleError);

    expect(() =>
      validateShieldTypedData(
        {
          domain: { name: 123, chainId: 8453 },
          types: { PermitSingle: [{ name: 'spender', type: 'address' }] },
          primaryType: 'PermitSingle',
          message: { spender: DEX_ROUTER }
        },
        BURNER,
        8453
      )
    ).toThrow(ShieldSignRuleError);

    expect(() =>
      validateShieldTypedData(
        {
          domain: { name: 'Permit2', chainId: 8453 },
          types: { PermitSingle: [{ name: 42, type: 'address' }] },
          primaryType: 'PermitSingle',
          message: { spender: DEX_ROUTER }
        },
        BURNER,
        8453
      )
    ).toThrow(ShieldSignRuleError);

    const parsed = validateShieldTypedData(
      {
        domain: {
          name: 'Permit2',
          version: '1',
          chainId: '8453',
          verifyingContract: '0x000000000022d473030f116ddee9f6b43ac78ba3',
          salt: VALID_SALT,
          extraDomainProp: 'strip-me'
        },
        types: { PermitSingle: [{ name: 'spender', type: 'address' }] },
        primaryType: 'PermitSingle',
        message: { spender: DEX_ROUTER },
        extraEnvelopeProp: 'strip-me'
      },
      BURNER,
      8453
    );
    expect(parsed.domain.salt).toBe(VALID_SALT);
    expect('extraDomainProp' in parsed.domain).toBe(false);
    expect('extraEnvelopeProp' in parsed).toBe(false);

    expect(() =>
      validateShieldTypedData(
        {
          domain: { name: 'Permit2', chainId: '   ' },
          types: { PermitSingle: [{ name: 'spender', type: 'address' }] },
          primaryType: 'PermitSingle',
          message: { spender: DEX_ROUTER }
        },
        BURNER,
        0
      )
    ).toThrow(ShieldSignRuleError);

    expect(() =>
      validateShieldTypedData(
        {
          domain: { name: 'Permit2', chainId: 8453n },
          types: { PermitSingle: [{ name: 'spender', type: 'address' }] },
          primaryType: 'PermitSingle',
          message: { spender: DEX_ROUTER }
        },
        BURNER,
        8453
      )
    ).not.toThrow();

    for (const invalidTypedData of [
      null,
      { domain: {}, types: {}, primaryType: '', message: {} },
      { domain: { version: 1 }, types: {}, primaryType: 'T', message: {} },
      { domain: { chainId: true }, types: {}, primaryType: 'T', message: {} },
      { domain: { chainId: '' }, types: {}, primaryType: 'T', message: {} },
      { domain: { verifyingContract: 123 }, types: {}, primaryType: 'T', message: {} },
      { domain: { verifyingContract: BURNER }, types: {}, primaryType: 'T', message: {} },
      { domain: { salt: 'not-hex' }, types: {}, primaryType: 'T', message: {} },
      { domain: { name: 'Calibur', chainId: 8453 }, types: {}, primaryType: 'Other', message: {} },
      { domain: { name: 'Permit2' }, types: { T: 'not-an-array' }, primaryType: 'T', message: {} },
      { domain: { name: 'Permit2' }, types: { T: [{ name: 'a', type: 1 }] }, primaryType: 'T', message: {} }
    ]) {
      expect(() => validateShieldTypedData(invalidTypedData, BURNER, 8453)).toThrow(ShieldSignRuleError);
    }
  });

  it('rejects extra/missing keys on authorization/batch/calls and non-positive chainId', () => {
    expect(() =>
      planShieldEvmSignature(
        { op: 'authorization', chainId: 8453, nonce: 0, extra: true },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      )
    ).toThrow(ShieldSignRuleError);

    expect(() =>
      planShieldEvmSignature(
        {
          op: 'batch',
          chainId: 8453,
          calls: [VALID_CALL],
          batchNonce: '0',
          salt: VALID_SALT,
          deadline: NOW + 600,
          extra: 'unexpected'
        },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      )
    ).toThrow(ShieldSignRuleError);

    expect(() =>
      planShieldEvmSignature(
        {
          op: 'batch',
          chainId: 8453,
          calls: [{ ...VALID_CALL, extra: 'unexpected' }],
          batchNonce: '0',
          salt: VALID_SALT,
          deadline: NOW + 600
        },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      )
    ).toThrow(ShieldSignRuleError);

    expect(() =>
      planShieldEvmSignature(
        { op: 'authorization', chainId: 0, nonce: 0 },
        { burnerAddress: BURNER, chain: { ...CHAIN_CONFIG, chainId: 0 }, nowSeconds: NOW }
      )
    ).toThrow(ShieldSignRuleError);

    expect(() =>
      planShieldEvmSignature(
        { op: 'authorization', chainId: 8453.5, nonce: 0 },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      )
    ).toThrow(ShieldSignRuleError);

    expect(
      planShieldEvmSignature(
        {
          op: 'batch',
          chainId: 8453,
          calls: [{ to: DEX_ROUTER, value: 100n, data: '0x' }],
          batchNonce: 0n,
          salt: VALID_SALT,
          deadline: NOW + 600
        },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      ).op
    ).toBe('batch');

    expect(() =>
      planShieldEvmSignature(
        {
          op: 'batch',
          chainId: 8453,
          calls: [{ to: DEX_ROUTER, value: -1n, data: '0x' }],
          batchNonce: 0n,
          salt: VALID_SALT,
          deadline: NOW + 600
        },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      )
    ).toThrow(ShieldSignRuleError);

    expect(() =>
      planShieldEvmSignature(
        {
          op: 'batch',
          chainId: 8453,
          calls: [{ to: DEX_ROUTER, value: 1n << 256n, data: '0x' }],
          batchNonce: 0n,
          salt: VALID_SALT,
          deadline: NOW + 600
        },
        { burnerAddress: BURNER, chain: CHAIN_CONFIG, nowSeconds: NOW }
      )
    ).toThrow(ShieldSignRuleError);
  });
});
