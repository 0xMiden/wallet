import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  zeroAddress,
  type Address,
  type Hex
} from 'viem';
import { arbitrum, arc } from 'viem/chains';

import { batchNonceOf } from 'lib/evm-relay/batch';
import type { PerpsCctpFundingConfig, RelayConfig } from 'lib/remote-config/schema';
import type { UsdcxExecutorSource } from 'lib/usdcx/constant';
import {
  addressToBytes32,
  buildDepositForBurnWithHookAndFeesArgs,
  buildExecutorBurnIntent,
  encodeExecutorHookData,
  encodeExecutorPayload,
  encodeHookFrame
} from 'lib/usdcx/executor';
import {
  CCTP_EXECUTOR_HOOK_NAME,
  CCTP_EXECUTOR_PAYLOAD_VERSION,
  CCTP_FORWARD_HOOK_NAME,
  ERC20_APPROVE_ABI,
  TOKEN_MESSENGER_WITH_FEES_ABI,
  USDCX_DEPOSIT_HOOK_DATA,
  USDCX_DEPOSIT_MAX_FEE,
  XRESERVE_ABI
} from 'lib/usdcx/protocol';

import {
  PerpsSignRuleError,
  planPerpsBurnerEvmSignature,
  validatePerpsL1Action,
  validatePerpsUserAction
} from './sign-rules';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const USDC: Address = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const MESSENGER: Address = '0x2222222222222222222222222222222222222222';
const FORWARDER: Address = '0x3333333333333333333333333333333333333333';
const EXECUTOR: Address = '0x4444444444444444444444444444444444444444';
const FEE_RECIPIENT: Address = '0x5555555555555555555555555555555555555555';
const CALIBUR: Address = '0x6666666666666666666666666666666666666666';
const XRESERVE: Address = '0x7777777777777777777777777777777777777777';
const HANDLER: Address = '0x8888888888888888888888888888888888888888';
const MIDEN_RECIPIENT: Hex = `0x${'00'.repeat(17)}${'ab'.repeat(15)}`;
const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR.slice(2)}`;
const NOW = 1_800_000_000;

const RELAY: RelayConfig = {
  baseUrl: 'https://relay.example',
  executor: EXECUTOR,
  feeRecipient: FEE_RECIPIENT,
  calibur: {
    address: CALIBUR,
    runtimeHash: `0x${'cc'.repeat(32)}`,
    domainName: 'Calibur',
    domainVersion: '1'
  },
  maxFee: { l1: 5_000_000, l2: 500_000 }
};

const CCTP: PerpsCctpFundingConfig = {
  chainId: 42161,
  usdc: USDC,
  tokenMessengerWithFees: MESSENGER,
  cctpForwarder: FORWARDER,
  bridge2: '0x9999999999999999999999999999999999999999',
  hyperEvmDomain: 19,
  relay: RELAY
};

describe('validatePerpsL1Action', () => {
  it.each([
    [null, 'Invalid L1 action payload'],
    [{ type: 'order', orders: [] }, 'Malformed orders payload'],
    [{ type: 'order', orders: [{}] }, 'Malformed orders payload'],
    [{ type: 'order', orders: [{ r: false }], builder: null }, 'Malformed order builder payload'],
    [{ type: 'modify' }, 'Malformed modify payload'],
    [{ type: 'batchModify', modifies: [] }, 'Malformed batchModify payload'],
    [{ type: 'batchModify', modifies: [{}] }, 'Malformed batchModify payload'],
    [{ type: 'updateIsolatedMargin', ntli: 0 }, 'Malformed isolated margin adjustment'],
    [{ type: 'updateLeverage', leverage: 0 }, 'Malformed leverage payload'],
    [{ type: 'cancel', cancels: [] }, 'Malformed cancel payload']
  ])('rejects malformed input %j', (action, reason) => {
    expect(validatePerpsL1Action(action, { closeOnly: false })).toEqual({ ok: false, reason });
  });

  it.each([
    [{ type: 'modify', order: { r: false } }, 'Close-Only mode permits reduceOnly modify only'],
    [
      { type: 'batchModify', modifies: [{ order: { r: true } }, { order: { r: false } }] },
      'Close-Only mode permits reduceOnly batchModify only'
    ]
  ])('rejects non-reducing amendments in Close-Only mode %j', (action, reason) => {
    expect(validatePerpsL1Action(action, { closeOnly: true })).toEqual({ ok: false, reason });
  });

  it.each([
    { type: 'modify', order: { r: true } },
    { type: 'batchModify', modifies: [{ order: { r: true } }] },
    { type: 'scheduleCancel' }
  ])('allows supported maintenance in Close-Only mode %j', action => {
    expect(validatePerpsL1Action(action, { closeOnly: true })).toEqual({ ok: true });
  });

  it('allows normal open orders, leverage updates, and cancels when closeOnly is false', () => {
    expect(
      validatePerpsL1Action(
        {
          type: 'order',
          orders: [{ a: 0, b: true, p: '100000', s: '0.01', r: false, t: { limit: { tif: 'Gtc' } } }],
          grouping: 'na'
        },
        { closeOnly: false }
      )
    ).toEqual({ ok: true });
    expect(
      validatePerpsL1Action({ type: 'updateLeverage', asset: 0, isCross: false, leverage: 5 }, { closeOnly: false })
    ).toEqual({ ok: true });
  });

  it('enforces default-deny Close-Only rules for all L1 actions', () => {
    expect(
      validatePerpsL1Action(
        {
          type: 'order',
          orders: [{ a: 0, b: false, p: '100000', s: '0.01', r: true, t: { limit: { tif: 'Ioc' } } }],
          grouping: 'na'
        },
        { closeOnly: true }
      )
    ).toEqual({ ok: true });

    expect(
      validatePerpsL1Action(
        {
          type: 'order',
          orders: [{ a: 0, b: true, p: '100000', s: '0.01', r: false, t: { limit: { tif: 'Gtc' } } }],
          grouping: 'na'
        },
        { closeOnly: true }
      ).ok
    ).toBe(false);

    expect(
      validatePerpsL1Action({ type: 'updateLeverage', asset: 0, isCross: true, leverage: 10 }, { closeOnly: true }).ok
    ).toBe(false);
    expect(
      validatePerpsL1Action(
        { type: 'updateIsolatedMargin', asset: 0, isBuy: true, ntli: 1_000_000 },
        { closeOnly: true }
      ).ok
    ).toBe(true);
    expect(
      validatePerpsL1Action(
        { type: 'updateIsolatedMargin', asset: 0, isBuy: true, ntli: -1_000_000 },
        { closeOnly: true }
      ).ok
    ).toBe(false);
    expect(validatePerpsL1Action({ type: 'cancel', cancels: [{ a: 0, o: 42 }] }, { closeOnly: true }).ok).toBe(true);
    expect(validatePerpsL1Action({ type: 'vaultTransfer', amount: '10' }, { closeOnly: true }).ok).toBe(false);

    const openOrder = {
      type: 'order',
      orders: [{ a: 0, b: true, p: '100000', s: '0.01', r: false, t: { limit: { tif: 'Gtc' } } }],
      grouping: 'na',
      builder: { b: `0x${USDC.slice(2).toUpperCase()}`, f: 50 }
    };
    expect(
      validatePerpsL1Action(openOrder, {
        closeOnly: false,
        allowedBuilder: USDC,
        maxBuilderFeeBps: 5
      })
    ).toEqual({ ok: true });
    expect(validatePerpsL1Action(openOrder, { closeOnly: false }).ok).toBe(false);
    expect(
      validatePerpsL1Action(openOrder, {
        closeOnly: true,
        allowedBuilder: USDC,
        maxBuilderFeeBps: 5
      }).ok
    ).toBe(false);
    expect(
      validatePerpsL1Action(
        {
          ...openOrder,
          orders: [{ a: 0, b: false, p: '100000', s: '0.01', r: true, t: { limit: { tif: 'Ioc' } } }]
        },
        { closeOnly: false, allowedBuilder: USDC, maxBuilderFeeBps: 5 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsL1Action(openOrder, {
        closeOnly: false,
        allowedBuilder: BURNER,
        maxBuilderFeeBps: 5
      }).ok
    ).toBe(false);
    expect(
      validatePerpsL1Action(
        { ...openOrder, builder: { b: FEE_RECIPIENT, f: 51 } },
        { closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 5 }
      ).ok
    ).toBe(false);
    // Zero builder fee (f: 0) must be omitted rather than submitted as f: 0
    expect(
      validatePerpsL1Action(
        { ...openOrder, builder: { b: USDC, f: 0 } },
        { closeOnly: false, allowedBuilder: USDC, maxBuilderFeeBps: 5 }
      ).ok
    ).toBe(false);
    // Non-finite maxBuilderFeeBps must fail closed
    expect(
      validatePerpsL1Action(openOrder, {
        closeOnly: false,
        allowedBuilder: USDC,
        maxBuilderFeeBps: Number.NaN
      }).ok
    ).toBe(false);
    expect(
      validatePerpsL1Action(
        { ...openOrder, builder: { b: FEE_RECIPIENT, f: -1 } },
        { closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 5 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsL1Action(
        { ...openOrder, builder: { b: FEE_RECIPIENT, f: 1.5 } },
        { closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 5 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsL1Action(
        {
          type: 'modify',
          oid: 1,
          order: { a: 0, b: true, p: '100000', s: '0.01', r: false, t: { limit: { tif: 'Gtc' } } },
          builder: { b: FEE_RECIPIENT, f: 10 }
        },
        { closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 5 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsL1Action(
        {
          type: 'batchModify',
          modifies: [
            { oid: 1, order: { a: 0, b: true, p: '100000', s: '0.01', r: false, t: { limit: { tif: 'Gtc' } } } }
          ],
          builder: { b: FEE_RECIPIENT, f: 10 }
        },
        { closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 5 }
      ).ok
    ).toBe(false);
  });
});

describe('validatePerpsUserAction', () => {
  it.each([
    [null, 'Invalid user action payload'],
    [{ type: 'unrecognized' }, 'Unsupported user action type: unrecognized'],
    [{ type: 'usdClassTransfer', toPerp: true, amount: 10 }, 'Malformed usdClassTransfer payload'],
    [{ type: 'usdClassTransfer', toPerp: true, amount: 'invalid' }, 'Malformed usdClassTransfer payload'],
    [{ type: 'withdraw3', destination: BURNER, amount: '0' }, 'Malformed withdraw3 payload'],
    [{ type: 'spotSend', destination: BURNER, token: 'BTC', amount: '1' }, 'Malformed spotSend payload'],
    [{ type: 'approveBuilderFee', builder: 'invalid', maxFeeRate: '0%' }, 'Malformed builder address'],
    [{ type: 'approveBuilderFee', builder: BURNER, maxFeeRate: '0%' }, 'Builder address does not match remote config'],
    [
      { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: '0.1' },
      'Builder fee exceeds configured maxBuilderFeeBps'
    ],
    [
      { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: '0.00001%' },
      'Builder fee exceeds configured maxBuilderFeeBps'
    ]
  ])('rejects invalid user actions %j', (action, reason) => {
    expect(
      validatePerpsUserAction(action, {
        network: 'mainnet',
        closeOnly: false,
        allowedBuilder: FEE_RECIPIENT,
        maxBuilderFeeBps: 10
      })
    ).toEqual({ ok: false, reason });
  });

  it('always rejects caller-supplied approveAgent payloads', () => {
    expect(
      validatePerpsUserAction(
        { type: 'approveAgent', agentAddress: BURNER, agentName: 'x', nonce: 1 },
        { network: 'mainnet', closeOnly: false, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(false);
  });

  it('enforces Close-Only and builder-fee caps on user actions', () => {
    expect(
      validatePerpsUserAction(
        { type: 'usdClassTransfer', amount: '50', toPerp: true, nonce: 1 },
        { network: 'mainnet', closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(true);
    expect(
      validatePerpsUserAction(
        { type: 'usdClassTransfer', amount: '50', toPerp: false, nonce: 1 },
        { network: 'mainnet', closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(true);
    expect(
      validatePerpsUserAction(
        { type: 'withdraw3', destination: BURNER, amount: '25', time: NOW },
        { network: 'mainnet', closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(true);
    expect(
      validatePerpsUserAction(
        { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: '0.02%', nonce: 1 },
        { network: 'mainnet', closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction(
        { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: '0.01%', nonce: 1 },
        { network: 'mainnet', closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(true);
    expect(
      validatePerpsUserAction(
        { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: '0.07%', nonce: 1 },
        { network: 'mainnet', closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 7 }
      ).ok
    ).toBe(true);
    for (const rate of ['0.0149%', '0.014%', '0.0101%']) {
      expect(
        validatePerpsUserAction(
          { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: rate, nonce: 1 },
          { network: 'mainnet', closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 1 }
        ).ok
      ).toBe(false);
    }
    for (const rate of ['0.0549%', '0.054%', '0.0501%']) {
      expect(
        validatePerpsUserAction(
          { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: rate, nonce: 1 },
          { network: 'mainnet', closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 5 }
        ).ok
      ).toBe(false);
    }
    for (const rate of ['0.0049%', '0.0001%']) {
      expect(
        validatePerpsUserAction(
          { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: rate, nonce: 1 },
          { network: 'mainnet', closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 0 }
        ).ok
      ).toBe(false);
    }
    expect(
      validatePerpsUserAction(
        { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: '0%', nonce: 1 },
        { network: 'mainnet', closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(true);
    expect(
      validatePerpsUserAction(
        { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: '0%', nonce: 1 },
        { network: 'mainnet', closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: -1 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction(
        { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: '0%', nonce: 1 },
        { network: 'mainnet', closeOnly: true, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 10 }
      ).ok
    ).toBe(false);
  });

  it('rejects cross-network hyperliquidChain and malformed or mismatched signatureChainId', () => {
    expect(
      validatePerpsUserAction(
        {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: BURNER,
          amount: '25',
          time: NOW
        },
        { network: 'testnet', closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction(
        {
          type: 'withdraw3',
          hyperliquidChain: 'Testnet',
          signatureChainId: '0x66eee',
          destination: BURNER,
          amount: '25',
          time: NOW
        },
        { network: 'mainnet', closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction(
        {
          type: 'withdraw3',
          hyperliquidChain: null,
          signatureChainId: '0x66eee',
          destination: BURNER,
          amount: '25',
          time: NOW
        },
        { network: 'testnet', closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction(
        {
          type: 'withdraw3',
          hyperliquidChain: 'Testnet',
          signatureChainId: '0x66eee',
          destination: BURNER,
          amount: '25',
          time: NOW
        },
        { network: 'testnet', closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(true);
    expect(
      validatePerpsUserAction(
        {
          type: 'withdraw3',
          hyperliquidChain: 'Testnet',
          signatureChainId: '0xa4b1',
          destination: BURNER,
          amount: '25',
          time: NOW
        },
        { network: 'testnet', closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction(
        {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0xa4b1',
          destination: BURNER,
          amount: '25',
          time: NOW
        },
        { network: 'mainnet', closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(true);
    expect(
      validatePerpsUserAction(
        {
          type: 'withdraw3',
          destination: BURNER,
          amount: '25',
          time: NOW
        },
        { network: 'testnet', closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(true);
    for (const badChainId of ['66eee', '0x066eee', '0x66EEE', '0x66eee_evil', null, 421614]) {
      expect(
        validatePerpsUserAction(
          {
            type: 'spotSend',
            hyperliquidChain: 'Testnet',
            signatureChainId: badChainId,
            destination: BURNER,
            token: 'USDC',
            amount: '10',
            time: NOW
          },
          { network: 'testnet', closeOnly: true, maxBuilderFeeBps: 0 }
        ).ok
      ).toBe(false);
    }
  });
});

describe('planPerpsBurnerEvmSignature', () => {
  const forwardHook = encodeHookFrame('hypercore-deposit', encodeAbiParameters([{ type: 'address' }], [BURNER]));
  const approveData = encodeFunctionData({
    abi: ERC20_APPROVE_ABI,
    functionName: 'approve',
    args: [MESSENGER, 10_000_000n]
  });
  const depositBurnData = encodeFunctionData({
    abi: TOKEN_MESSENGER_WITH_FEES_ABI,
    functionName: 'depositForBurnWithHookAndFees',
    args: [
      9_500_000n,
      CCTP.hyperEvmDomain,
      `0x000000000000000000000000${FORWARDER.slice(2)}`,
      USDC,
      `0x000000000000000000000000${FORWARDER.slice(2)}`,
      forwardHook,
      { signedQuote: '0x1234', refundAddress: BURNER }
    ]
  });
  const feeData = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [FEE_RECIPIENT, 250_000n]
  });

  const validDepositBatch = {
    op: 'batch',
    chainId: CCTP.chainId,
    calls: [
      { to: USDC, value: '0', data: approveData },
      { to: MESSENGER, value: '0', data: depositBurnData },
      { to: USDC, value: '0', data: feeData }
    ],
    batchNonce: batchNonceOf(1n).toString(),
    salt: SALT,
    deadline: NOW + 600
  };

  it.each([
    [null, 'request'],
    [{ op: 'authorization', chainId: CCTP.chainId, nonce: -1 }, 'nonce'],
    [{ op: 'authorization', chainId: arc.id, nonce: 0 }, 'chain-id'],
    [{ op: 'unknown', chainId: CCTP.chainId }, 'op'],
    [{ ...validDepositBatch, calls: [] }, 'calls'],
    [{ ...validDepositBatch, calls: [null, validDepositBatch.calls[1]] }, 'calls'],
    [{ ...validDepositBatch, calls: [{ to: zeroAddress }, validDepositBatch.calls[1]] }, 'call-to'],
    [{ ...validDepositBatch, calls: [{ to: USDC, data: 'invalid' }, validDepositBatch.calls[1]] }, 'call-data'],
    [
      { ...validDepositBatch, calls: [{ ...validDepositBatch.calls[0], value: '-1' }, validDepositBatch.calls[1]] },
      'call-value'
    ],
    [{ ...validDepositBatch, batchNonce: '0' }, 'batch-nonce'],
    [{ ...validDepositBatch, salt: '0x' }, 'salt'],
    [{ ...validDepositBatch, deadline: NOW }, 'deadline'],
    [{ ...validDepositBatch, deadline: NOW + 2 * 86_400 }, 'deadline']
  ])('refuses invalid signing request %j', (request, reason) => {
    expect(() =>
      planPerpsBurnerEvmSignature(request, {
        burnerAddress: BURNER,
        cctpConfig: CCTP,
        relayConfig: RELAY,
        nowSeconds: NOW,
        closeOnly: false
      })
    ).toThrow(`Perps EVM signature refused: ${reason}`);
  });

  it('accepts a valid 3-call Arbitrum CCTP deposit batch and computes Calibur digest', () => {
    const plan = planPerpsBurnerEvmSignature(validDepositBatch, {
      burnerAddress: BURNER,
      cctpConfig: CCTP,
      relayConfig: RELAY,
      nowSeconds: NOW,
      closeOnly: false
    });
    expect(plan.op).toBe('batch');
    expect(plan.digest).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('normalizes mixed-case cctpConfig.usdc in validateApproveCall', () => {
    const plan = planPerpsBurnerEvmSignature(validDepositBatch, {
      burnerAddress: BURNER,
      cctpConfig: {
        ...CCTP,
        usdc: '0xAF88d065e77c8cC2239327C5EDb3A432268e5831'
      },
      relayConfig: RELAY,
      nowSeconds: NOW,
      closeOnly: false
    });
    expect(plan.op).toBe('batch');
  });

  it('rejects Arbitrum->HyperCore deposit batch when closeOnly is true, arbitrary transfer calls, or wrong mintRecipient', () => {
    expect(() =>
      planPerpsBurnerEvmSignature(validDepositBatch, {
        burnerAddress: BURNER,
        cctpConfig: CCTP,
        relayConfig: RELAY,
        nowSeconds: NOW,
        closeOnly: true
      })
    ).toThrow(PerpsSignRuleError);

    const attackerTransfer = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'transfer',
      args: [BURNER, 50_000_000n]
    });
    expect(() =>
      planPerpsBurnerEvmSignature(
        {
          ...validDepositBatch,
          calls: [
            { to: USDC, value: '0', data: attackerTransfer },
            { to: MESSENGER, value: '0', data: depositBurnData }
          ]
        },
        {
          burnerAddress: BURNER,
          cctpConfig: CCTP,
          relayConfig: RELAY,
          nowSeconds: NOW,
          closeOnly: false
        }
      )
    ).toThrow(PerpsSignRuleError);

    const wrongMintRecipient = encodeFunctionData({
      abi: TOKEN_MESSENGER_WITH_FEES_ABI,
      functionName: 'depositForBurnWithHookAndFees',
      args: [
        9_500_000n,
        CCTP.hyperEvmDomain,
        `0x000000000000000000000000${EXECUTOR.slice(2)}`,
        USDC,
        `0x000000000000000000000000${FORWARDER.slice(2)}`,
        forwardHook,
        { signedQuote: '0x1234', refundAddress: BURNER }
      ]
    });
    expect(() =>
      planPerpsBurnerEvmSignature(
        {
          ...validDepositBatch,
          calls: [
            { to: USDC, value: '0', data: approveData },
            { to: MESSENGER, value: '0', data: wrongMintRecipient }
          ]
        },
        {
          burnerAddress: BURNER,
          cctpConfig: CCTP,
          relayConfig: RELAY,
          nowSeconds: NOW,
          closeOnly: false
        }
      )
    ).toThrow(PerpsSignRuleError);
  });

  it('allows verified Miden withdrawal CCTP batches even under closeOnly', () => {
    const source: UsdcxExecutorSource = {
      route: 'cctp-executor',
      chain: arbitrum,
      domain: 3,
      usdc: USDC,
      tokenMessengerWithFees: MESSENGER,
      irisApi: 'https://iris-api.circle.com',
      target: {
        domain: 99,
        midenDomain: 99,
        chain: arc,
        xReserve: XRESERVE,
        executor: EXECUTOR,
        handler: HANDLER,
        usdc: USDC,
        attestationApi: 'https://iris-api.circle.com',
        irisApi: 'https://iris-api.circle.com'
      }
    };
    const intent = buildExecutorBurnIntent('9.5', source, MIDEN_RECIPIENT, BURNER);
    const burnArgs = buildDepositForBurnWithHookAndFeesArgs(
      source,
      intent,
      { signedQuote: '0xabcd', feeTotalAmount: 50_000n, expiresAt: NOW + 1000 },
      BURNER
    );
    const withdrawBurnData = encodeFunctionData({
      abi: TOKEN_MESSENGER_WITH_FEES_ABI,
      functionName: 'depositForBurnWithHookAndFees',
      args: burnArgs
    });
    const plan = planPerpsBurnerEvmSignature(
      {
        op: 'batch',
        chainId: CCTP.chainId,
        calls: [
          { to: USDC, value: '0', data: approveData },
          { to: MESSENGER, value: '0', data: withdrawBurnData }
        ],
        batchNonce: batchNonceOf(2n).toString(),
        salt: SALT,
        deadline: NOW + 600
      },
      {
        burnerAddress: BURNER,
        cctpConfig: CCTP,
        relayConfig: RELAY,
        nowSeconds: NOW,
        closeOnly: true,
        withdrawTarget: {
          midenDomain: 99,
          executor: EXECUTOR,
          handler: HANDLER,
          xReserve: XRESERVE,
          usdc: USDC,
          expectedMidenRecipient: MIDEN_RECIPIENT
        }
      }
    );
    expect(plan.op).toBe('batch');

    expect(() =>
      planPerpsBurnerEvmSignature(
        {
          op: 'batch',
          chainId: CCTP.chainId,
          calls: [
            { to: USDC, value: '0', data: approveData },
            { to: MESSENGER, value: '0', data: withdrawBurnData }
          ],
          batchNonce: batchNonceOf(2n).toString(),
          salt: SALT,
          deadline: NOW + 600
        },
        {
          burnerAddress: BURNER,
          cctpConfig: CCTP,
          relayConfig: RELAY,
          nowSeconds: NOW,
          closeOnly: true,
          withdrawTarget: {
            midenDomain: 99,
            executor: EXECUTOR,
            handler: HANDLER,
            xReserve: XRESERVE,
            usdc: USDC,
            expectedMidenRecipient: `0x${'00'.repeat(17)}${'cd'.repeat(15)}`
          }
        }
      )
    ).toThrow(PerpsSignRuleError);
  });

  it('rejects unframed, wrong-frame, multi-frame, or non-ABI deposit hooks and tampered withdraw hook fields', () => {
    const makeDepositReq = (hookData: Hex) => ({
      op: 'batch',
      chainId: CCTP.chainId,
      calls: [
        { to: USDC, value: '0', data: approveData },
        {
          to: MESSENGER,
          value: '0',
          data: encodeFunctionData({
            abi: TOKEN_MESSENGER_WITH_FEES_ABI,
            functionName: 'depositForBurnWithHookAndFees',
            args: [
              9_500_000n,
              CCTP.hyperEvmDomain,
              `0x000000000000000000000000${FORWARDER.slice(2)}`,
              USDC,
              `0x000000000000000000000000${FORWARDER.slice(2)}`,
              hookData,
              { signedQuote: '0x1234', refundAddress: BURNER }
            ]
          })
        }
      ],
      batchNonce: batchNonceOf(1n).toString(),
      salt: SALT,
      deadline: NOW + 600
    });
    const depositCtx = {
      burnerAddress: BURNER,
      cctpConfig: CCTP,
      relayConfig: RELAY,
      nowSeconds: NOW,
      closeOnly: false
    };

    const badDepositHooks: Hex[] = [
      // Empty hook
      '0x',
      // Unframed <66-char hook containing burnerAddress
      `0xdead${BURNER.slice(2)}` as Hex,
      // Wrong frame name with burner address embedded
      encodeHookFrame('wrong-hook-name', encodeAbiParameters([{ type: 'address' }], [BURNER])),
      // Wrong frame version
      concatHex([forwardHook.slice(0, 50) as Hex, '0x00000002', `0x${forwardHook.slice(58)}` as Hex]),
      // Extra trailing frame alongside hypercore-deposit
      concatHex([forwardHook, encodeHookFrame('extra-frame', '0x1234')]),
      // Extra garbage bytes around burner address inside payload (not exact ABI address)
      encodeHookFrame('hypercore-deposit', concatHex(['0xdeadbeef', BURNER])),
      // Trailing bytes after 32-byte ABI-encoded address
      encodeHookFrame(
        'hypercore-deposit',
        concatHex([encodeAbiParameters([{ type: 'address' }], [BURNER]), '0xdeadbeef'])
      ),
      // Wrong burner address inside valid ABI frame
      encodeHookFrame(
        'hypercore-deposit',
        encodeAbiParameters([{ type: 'address' }], ['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'])
      )
    ];
    for (const badHook of badDepositHooks) {
      expect(() => planPerpsBurnerEvmSignature(makeDepositReq(badHook), depositCtx)).toThrow(PerpsSignRuleError);
    }

    const OTHER_ADDR: Address = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const validTarget = {
      midenDomain: 99,
      executor: EXECUTOR,
      handler: HANDLER,
      xReserve: XRESERVE,
      usdc: USDC,
      expectedMidenRecipient: MIDEN_RECIPIENT
    };
    const makeWithdrawReq = (hookData: Hex) => ({
      op: 'batch',
      chainId: CCTP.chainId,
      calls: [
        { to: USDC, value: '0', data: approveData },
        {
          to: MESSENGER,
          value: '0',
          data: encodeFunctionData({
            abi: TOKEN_MESSENGER_WITH_FEES_ABI,
            functionName: 'depositForBurnWithHookAndFees',
            args: [
              9_500_000n,
              99,
              addressToBytes32(EXECUTOR),
              USDC,
              addressToBytes32(EXECUTOR),
              hookData,
              { signedQuote: '0xabcd', refundAddress: BURNER }
            ]
          })
        }
      ],
      batchNonce: batchNonceOf(2n).toString(),
      salt: SALT,
      deadline: NOW + 600
    });
    const withdrawCtx = {
      burnerAddress: BURNER,
      cctpConfig: CCTP,
      relayConfig: RELAY,
      nowSeconds: NOW,
      closeOnly: true,
      withdrawTarget: validTarget
    };
    const wrapExecPayload = (handlerData: Hex) => {
      const payload = encodeAbiParameters(
        [{ type: 'uint8' }, { type: 'bytes32' }, { type: 'address' }, { type: 'bytes' }],
        [CCTP_EXECUTOR_PAYLOAD_VERSION, addressToBytes32(BURNER), HANDLER, handlerData]
      );
      return concatHex([
        encodeHookFrame(CCTP_FORWARD_HOOK_NAME, '0x'),
        encodeHookFrame(CCTP_EXECUTOR_HOOK_NAME, payload)
      ]);
    };
    const validCalldata = encodeFunctionData({
      abi: XRESERVE_ABI,
      functionName: 'depositToRemote',
      args: [0n, 99, MIDEN_RECIPIENT, USDC, USDCX_DEPOSIT_MAX_FEE, USDCX_DEPOSIT_HOOK_DATA]
    });
    const makeHandlerData = (
      xReserveTarget: Address,
      approvalTarget: Address,
      depositCalldata: Hex,
      amountIndices: readonly bigint[]
    ) =>
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'address' }, { type: 'bytes' }, { type: 'uint256[]' }],
        [xReserveTarget, approvalTarget, depositCalldata, amountIndices]
      );

    const source: UsdcxExecutorSource = {
      route: 'cctp-executor',
      chain: arbitrum,
      domain: 3,
      usdc: USDC,
      tokenMessengerWithFees: MESSENGER,
      irisApi: 'https://iris-api.circle.com',
      target: {
        domain: 99,
        midenDomain: 99,
        chain: arc,
        xReserve: XRESERVE,
        executor: EXECUTOR,
        handler: HANDLER,
        usdc: USDC,
        attestationApi: 'https://iris-api.circle.com',
        irisApi: 'https://iris-api.circle.com'
      }
    };
    const validExecHook = encodeExecutorHookData(source.target, MIDEN_RECIPIENT, BURNER);
    const badWithdrawHooks: Hex[] = [
      // Leading unvalidated frame
      concatHex([encodeHookFrame('evil-prefix', '0x1234'), validExecHook]),
      // Tampered forward frame payload
      concatHex([
        encodeHookFrame(CCTP_FORWARD_HOOK_NAME, '0x1234'),
        encodeHookFrame(CCTP_EXECUTOR_HOOK_NAME, encodeExecutorPayload(source.target, MIDEN_RECIPIENT, BURNER))
      ]),
      // Tampered xReserveTarget
      wrapExecPayload(makeHandlerData(OTHER_ADDR, XRESERVE, validCalldata, [4n])),
      // Tampered approvalTarget
      wrapExecPayload(makeHandlerData(XRESERVE, OTHER_ADDR, validCalldata, [4n])),
      // Tampered amountIndices
      wrapExecPayload(makeHandlerData(XRESERVE, XRESERVE, validCalldata, [36n])),
      // Extra amountIndices entry
      wrapExecPayload(makeHandlerData(XRESERVE, XRESERVE, validCalldata, [4n, 4n])),
      // Tampered value !== 0n
      wrapExecPayload(
        makeHandlerData(
          XRESERVE,
          XRESERVE,
          encodeFunctionData({
            abi: XRESERVE_ABI,
            functionName: 'depositToRemote',
            args: [1n, 99, MIDEN_RECIPIENT, USDC, USDCX_DEPOSIT_MAX_FEE, USDCX_DEPOSIT_HOOK_DATA]
          }),
          [4n]
        )
      ),
      // Tampered localToken !== target.usdc
      wrapExecPayload(
        makeHandlerData(
          XRESERVE,
          XRESERVE,
          encodeFunctionData({
            abi: XRESERVE_ABI,
            functionName: 'depositToRemote',
            args: [0n, 99, MIDEN_RECIPIENT, OTHER_ADDR, USDCX_DEPOSIT_MAX_FEE, USDCX_DEPOSIT_HOOK_DATA]
          }),
          [4n]
        )
      ),
      // Tampered maxFee !== USDCX_DEPOSIT_MAX_FEE
      wrapExecPayload(
        makeHandlerData(
          XRESERVE,
          XRESERVE,
          encodeFunctionData({
            abi: XRESERVE_ABI,
            functionName: 'depositToRemote',
            args: [0n, 99, MIDEN_RECIPIENT, USDC, 1n, USDCX_DEPOSIT_HOOK_DATA]
          }),
          [4n]
        )
      ),
      // Tampered depositToRemote hookData !== USDCX_DEPOSIT_HOOK_DATA
      wrapExecPayload(
        makeHandlerData(
          XRESERVE,
          XRESERVE,
          encodeFunctionData({
            abi: XRESERVE_ABI,
            functionName: 'depositToRemote',
            args: [0n, 99, MIDEN_RECIPIENT, USDC, USDCX_DEPOSIT_MAX_FEE, '0x1234']
          }),
          [4n]
        )
      )
    ];
    for (const badWithdraw of badWithdrawHooks) {
      expect(() => planPerpsBurnerEvmSignature(makeWithdrawReq(badWithdraw), withdrawCtx)).toThrow(PerpsSignRuleError);
    }

    // Single [executorFrame] without forwardFrame is permitted
    const singleExecHook = encodeHookFrame(
      CCTP_EXECUTOR_HOOK_NAME,
      encodeExecutorPayload(source.target, MIDEN_RECIPIENT, BURNER)
    );
    expect(planPerpsBurnerEvmSignature(makeWithdrawReq(singleExecHook), withdrawCtx).op).toBe('batch');

    // All-zero Miden recipient is rejected even if expectedMidenRecipient is omitted
    const zeroRecipientHook = encodeExecutorHookData(source.target, `0x${'00'.repeat(32)}` as Hex, BURNER);
    expect(() =>
      planPerpsBurnerEvmSignature(makeWithdrawReq(zeroRecipientHook), {
        ...withdrawCtx,
        withdrawTarget: {
          midenDomain: 99,
          executor: EXECUTOR,
          handler: HANDLER,
          xReserve: XRESERVE,
          usdc: USDC
        }
      })
    ).toThrow(PerpsSignRuleError);
  });

  it('covers remaining validatePerpsL1Action, validatePerpsUserAction, and planPerpsBurnerEvmSignature edge branches', () => {
    // L1 validation edges
    expect(validatePerpsL1Action(null, { closeOnly: false }).ok).toBe(false);
    expect(validatePerpsL1Action({ type: 'order', orders: [] }, { closeOnly: false }).ok).toBe(false);
    expect(validatePerpsL1Action({ type: 'modify', order: { r: true } }, { closeOnly: true }).ok).toBe(true);
    expect(validatePerpsL1Action({ type: 'modify', order: { r: false } }, { closeOnly: true }).ok).toBe(false);
    expect(validatePerpsL1Action({ type: 'modify', order: null }, { closeOnly: false }).ok).toBe(false);
    expect(
      validatePerpsL1Action({ type: 'batchModify', modifies: [{ order: { r: true } }] }, { closeOnly: true }).ok
    ).toBe(true);
    expect(
      validatePerpsL1Action({ type: 'batchModify', modifies: [{ order: { r: false } }] }, { closeOnly: true }).ok
    ).toBe(false);
    expect(validatePerpsL1Action({ type: 'batchModify', modifies: [] }, { closeOnly: false }).ok).toBe(false);
    expect(validatePerpsL1Action({ type: 'updateIsolatedMargin', ntli: 0 }, { closeOnly: false }).ok).toBe(false);
    expect(validatePerpsL1Action({ type: 'updateLeverage', leverage: 0 }, { closeOnly: false }).ok).toBe(false);
    expect(validatePerpsL1Action({ type: 'updateLeverage', leverage: 5 }, { closeOnly: false }).ok).toBe(true);
    expect(validatePerpsL1Action({ type: 'cancel', cancels: [] }, { closeOnly: false }).ok).toBe(false);
    expect(validatePerpsL1Action({ type: 'cancelByCloid', cancels: [] }, { closeOnly: false }).ok).toBe(false);
    expect(
      validatePerpsL1Action({ type: 'cancelByCloid', cancels: [{ asset: 0, cloid: '0x01' }] }, { closeOnly: false }).ok
    ).toBe(true);
    expect(validatePerpsL1Action({ type: 'scheduleCancel', time: NOW + 10 }, { closeOnly: true }).ok).toBe(true);

    // User action validation edges
    const userOpts = {
      network: 'mainnet' as const,
      closeOnly: false,
      allowedBuilder: FEE_RECIPIENT,
      maxBuilderFeeBps: 5
    };
    expect(validatePerpsUserAction(undefined, userOpts).ok).toBe(false);
    expect(validatePerpsUserAction({ type: 'unknownUserAction' }, userOpts).ok).toBe(false);
    expect(validatePerpsUserAction({ type: 'usdClassTransfer', toPerp: 'yes', amount: '1' }, userOpts).ok).toBe(false);
    expect(validatePerpsUserAction({ type: 'withdraw3', destination: 'bad', amount: '1' }, userOpts).ok).toBe(false);
    expect(
      validatePerpsUserAction({ type: 'spotSend', destination: BURNER, token: 'USDC', amount: '5' }, userOpts).ok
    ).toBe(true);
    expect(
      validatePerpsUserAction({ type: 'spotSend', destination: BURNER, token: 'ETH', amount: '5' }, userOpts).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction({ type: 'approveBuilderFee', builder: 'bad', maxFeeRate: '0.01%' }, userOpts).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction({ type: 'approveBuilderFee', builder: BURNER, maxFeeRate: '0.01%' }, userOpts).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction({ type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: 'invalid' }, userOpts).ok
    ).toBe(false);

    // EVM batch planner structural & security edges
    const ctx = { burnerAddress: BURNER, cctpConfig: CCTP, relayConfig: RELAY, nowSeconds: NOW, closeOnly: false };
    expect(() => planPerpsBurnerEvmSignature(null, ctx)).toThrow(PerpsSignRuleError);
    expect(() => planPerpsBurnerEvmSignature({ ...validDepositBatch, chainId: 1 }, ctx)).toThrow(PerpsSignRuleError);
    expect(() => planPerpsBurnerEvmSignature({ op: 'authorization', chainId: CCTP.chainId, nonce: -1 }, ctx)).toThrow(
      PerpsSignRuleError
    );
    expect(() => planPerpsBurnerEvmSignature({ ...validDepositBatch, op: 'unknownOp' }, ctx)).toThrow(
      PerpsSignRuleError
    );
    expect(() =>
      planPerpsBurnerEvmSignature({ ...validDepositBatch, calls: [validDepositBatch.calls[0]] }, ctx)
    ).toThrow(PerpsSignRuleError);
    expect(() =>
      planPerpsBurnerEvmSignature(
        { ...validDepositBatch, calls: [{ to: zeroAddress, value: '0', data: '0x' }, validDepositBatch.calls[1]] },
        ctx
      )
    ).toThrow(PerpsSignRuleError);
    expect(() =>
      planPerpsBurnerEvmSignature(
        { ...validDepositBatch, calls: [{ to: USDC, value: '0', data: '0x123' }, validDepositBatch.calls[1]] },
        ctx
      )
    ).toThrow(PerpsSignRuleError);
    expect(() =>
      planPerpsBurnerEvmSignature(
        {
          ...validDepositBatch,
          calls: [{ to: USDC, value: 'not-uint', data: approveData }, validDepositBatch.calls[1]]
        },
        ctx
      )
    ).toThrow(PerpsSignRuleError);
    expect(() =>
      planPerpsBurnerEvmSignature({ ...validDepositBatch, batchNonce: '999999999999999999999999' }, ctx)
    ).toThrow(PerpsSignRuleError);
    expect(() => planPerpsBurnerEvmSignature({ ...validDepositBatch, salt: `0x${'00'.repeat(32)}` }, ctx)).toThrow(
      PerpsSignRuleError
    );
    expect(() => planPerpsBurnerEvmSignature({ ...validDepositBatch, deadline: NOW - 1 }, ctx)).toThrow(
      PerpsSignRuleError
    );
    expect(() => planPerpsBurnerEvmSignature({ ...validDepositBatch, deadline: NOW + 999_999 }, ctx)).toThrow(
      PerpsSignRuleError
    );

    const badFeeData = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'transfer',
      args: [FEE_RECIPIENT, BigInt(RELAY.maxFee.l2) + 1n]
    });
    expect(() =>
      planPerpsBurnerEvmSignature(
        {
          ...validDepositBatch,
          calls: [validDepositBatch.calls[0], validDepositBatch.calls[1], { to: USDC, value: '0', data: badFeeData }]
        },
        ctx
      )
    ).toThrow(PerpsSignRuleError);
  });

  it('accepts a valid Calibur EIP-7702 authorization with the initial nonce', () => {
    const auth = planPerpsBurnerEvmSignature(
      { op: 'authorization', chainId: CCTP.chainId, nonce: 0 },
      {
        burnerAddress: BURNER,
        cctpConfig: CCTP,
        relayConfig: RELAY,
        nowSeconds: NOW,
        closeOnly: true
      }
    );
    expect(auth).toMatchObject({
      op: 'authorization',
      authorization: { address: CALIBUR, chainId: CCTP.chainId, nonce: 0 }
    });
  });
});
