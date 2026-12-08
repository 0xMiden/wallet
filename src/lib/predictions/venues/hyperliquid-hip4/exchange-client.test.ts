import type { Address } from 'viem';

import type { PredictionsSignerPort } from 'lib/predictions/signing';
import { reportOperation } from 'lib/telemetry/report-operation';

import { buildHip4ExchangeClient, buildPredictionsOrderAction, resolvePredictionsBuilder } from './exchange-client';
import type { Hip4InfoClient } from './info-client';

jest.mock('lib/telemetry/report-operation', () => ({
  reportOperation: jest.fn()
}));

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const AGENT: Address = '0x2222222222222222222222222222222222222222';
const BUILDER: Address = '0x3333333333333333333333333333333333333333';

describe('HIP-4 exchange client and order action construction', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('always sets r=false and grouping=na, and omits builder on sell orders or Close-Only mode', () => {
    expect(resolvePredictionsBuilder([{ b: true }], { address: BUILDER, feeBps: 5 }, false)).toEqual({
      address: BUILDER,
      feeBps: 5
    });
    expect(resolvePredictionsBuilder([{ b: false }], { address: BUILDER, feeBps: 5 }, false)).toBeNull();
    expect(resolvePredictionsBuilder([{ b: true }], { address: BUILDER, feeBps: 5 }, true)).toBeNull();

    const buyAction = buildPredictionsOrderAction({
      accountPublicKey: 'pk1',
      burnerIndex: 0,
      burnerAddress: BURNER,
      outcomeId: 5,
      side: 0,
      isBuy: true,
      price: '0.625',
      shares: '10',
      tif: 'Gtc',
      closeOnly: false,
      builder: { address: BUILDER, feeBps: 5 }
    });
    expect(buyAction.grouping).toBe('na');
    expect(buyAction.orders[0]).toMatchObject({ a: 100_000_050, b: true, r: false, p: '0.625', s: '10' });
    expect(buyAction.builder).toEqual({ b: BUILDER.toLowerCase(), f: 50 });

    const sellAction = buildPredictionsOrderAction({
      accountPublicKey: 'pk1',
      burnerIndex: 0,
      burnerAddress: BURNER,
      outcomeId: 5,
      side: 0,
      isBuy: false,
      price: '0.6',
      shares: '10',
      tif: 'Ioc',
      closeOnly: false,
      builder: { address: BUILDER, feeBps: 5 }
    });
    expect(sellAction.builder).toBeUndefined();
    expect(sellAction.orders[0]!.r).toBe(false);
  });

  it('places order through Vault signer, auto-approves agent, and reports predictions_order telemetry', async () => {
    const signer: PredictionsSignerPort = {
      predictionsListBurners: jest.fn(async () => []),
      predictionsCreateBurner: jest.fn(),
      predictionsRenameBurner: jest.fn(),
      predictionsRestoreBurners: jest.fn(),
      predictionsPreviewBurnerAddresses: jest.fn(),
      predictionsEnsureAgent: jest.fn(async () => ({
        agentAddress: AGENT,
        approveAgentAction: {
          type: 'approveAgent' as const,
          hyperliquidChain: 'Mainnet' as const,
          signatureChainId: '0x66eee' as const,
          agentAddress: AGENT,
          agentName: 'Bread',
          nonce: 1
        },
        signature: {
          r: `0x${'11'.repeat(32)}` as `0x${string}`,
          s: `0x${'22'.repeat(32)}` as `0x${string}`,
          v: 27 as const
        },
        nonce: 1,
        alreadyApproved: false
      })),
      predictionsMarkAgentApproved: jest.fn(async () => {}),
      predictionsSignL1Action: jest.fn(async () => ({
        signature: {
          r: `0x${'33'.repeat(32)}` as `0x${string}`,
          s: `0x${'44'.repeat(32)}` as `0x${string}`,
          v: 28 as const
        },
        nonce: 2,
        rawHex: '0x01' as const,
        agentAddress: AGENT
      })),
      predictionsSignUserAction: jest.fn(),
      predictionsSignBurnerEvmOp: jest.fn()
    };

    const fetchImpl = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action?: { type?: string } };
      const body =
        payload.action?.type === 'approveAgent'
          ? { status: 'ok', response: { type: 'default' } }
          : { status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 99 } }] } } };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(body)
      } as Response;
    }) as unknown as typeof fetch;

    const storageData: Record<string, unknown> = {};
    const storage = {
      get: async (keys: string[]) =>
        Object.fromEntries(keys.filter(k => k in storageData).map(k => [k, storageData[k]])),
      set: async (items: Record<string, unknown>) => {
        Object.assign(storageData, items);
      },
      remove: async (keys: string[]) => {
        for (const k of keys) delete storageData[k];
      }
    };

    const infoClient = {
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserFillsByTime: jest.fn(async () => [])
    } as unknown as Hip4InfoClient;

    const exchange = buildHip4ExchangeClient({
      apiUrl: 'https://api.example',
      signer,
      infoClient,
      fetchImpl,
      storage
    });

    const res = await exchange.placeOrder({
      accountPublicKey: 'pk1',
      burnerIndex: 0,
      burnerAddress: BURNER,
      outcomeId: 5,
      side: 0,
      isBuy: true,
      price: '0.62',
      shares: '20',
      tif: 'Gtc',
      closeOnly: false
    });

    expect(res.ok).toBe(true);
    expect(signer.predictionsMarkAgentApproved).toHaveBeenCalledWith('pk1', 0, AGENT);
    expect(reportOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'predictions_order', result: 'completed' })
    );

    const cancelRes = await exchange.cancelOrders({
      accountPublicKey: 'pk1',
      burnerIndex: 0,
      burnerAddress: BURNER,
      cancels: [{ outcomeId: 5, side: 0, oid: 99 }]
    });
    expect(Array.isArray(cancelRes)).toBe(true);
    const lastPayload = JSON.parse(
      String(((fetchImpl as unknown as jest.Mock).mock.calls.at(-1)?.[1] as RequestInit | undefined)?.body ?? '{}')
    ) as {
      action?: { type?: string; cancels?: Array<{ a: number; o: number }> };
    };
    expect(lastPayload.action).toEqual({
      type: 'cancel',
      cancels: [{ a: 100_000_050, o: 99 }]
    });
  });
});
