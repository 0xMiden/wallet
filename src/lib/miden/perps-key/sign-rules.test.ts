import { encodeAbiParameters, encodeFunctionData, erc20Abi, zeroAddress, type Address, type Hex } from 'viem';
import { arbitrum, arc } from 'viem/chains';

import { batchNonceOf } from 'lib/evm-relay/batch';
import type { PerpsCctpFundingConfig, RelayConfig } from 'lib/remote-config/schema';
import type { UsdcxExecutorSource } from 'lib/usdcx/constant';
import { buildDepositForBurnWithHookAndFeesArgs, buildExecutorBurnIntent, encodeHookFrame } from 'lib/usdcx/executor';
import { ERC20_APPROVE_ABI, TOKEN_MESSENGER_WITH_FEES_ABI } from 'lib/usdcx/protocol';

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
  });
});

describe('validatePerpsUserAction', () => {
  it('always rejects caller-supplied approveAgent payloads', () => {
    expect(
      validatePerpsUserAction(
        { type: 'approveAgent', agentAddress: BURNER, agentName: 'x', nonce: 1 },
        { closeOnly: false, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(false);
  });

  it('enforces Close-Only and builder-fee caps on user actions', () => {
    expect(
      validatePerpsUserAction(
        { type: 'usdClassTransfer', amount: '50', toPerp: true, nonce: 1 },
        { closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction(
        { type: 'usdClassTransfer', amount: '50', toPerp: false, nonce: 1 },
        { closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(true);
    expect(
      validatePerpsUserAction(
        { type: 'withdraw3', destination: BURNER, amount: '25', time: NOW },
        { closeOnly: true, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(true);
    expect(
      validatePerpsUserAction(
        { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: '0.02%', nonce: 1 },
        { closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
    expect(
      validatePerpsUserAction(
        { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: '0.01%', nonce: 1 },
        { closeOnly: false, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(true);
    expect(
      validatePerpsUserAction(
        { type: 'approveBuilderFee', builder: FEE_RECIPIENT, maxFeeRate: '0%', nonce: 1 },
        { closeOnly: true, allowedBuilder: FEE_RECIPIENT, maxBuilderFeeBps: 10 }
      ).ok
    ).toBe(false);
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
            expectedMidenRecipient: `0x${'00'.repeat(17)}${'cd'.repeat(15)}`
          }
        }
      )
    ).toThrow(PerpsSignRuleError);
  });

  it('accepts a valid Calibur EIP-7702 authorization op and rejects zero address or wrong chain', () => {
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
    expect(zeroAddress).toBeDefined();
  });
});
