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

  it('omits builder when burner lacks onchain builder approval and preserves CLOID when reconciliation fails', async () => {
    const signedActions: Array<Record<string, unknown>> = [];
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
        alreadyApproved: true
      })),
      predictionsMarkAgentApproved: jest.fn(async () => {}),
      predictionsSignL1Action: jest.fn(async (_pk, _idx, action) => {
        signedActions.push(action);
        return {
          signature: {
            r: `0x${'33'.repeat(32)}` as `0x${string}`,
            s: `0x${'44'.repeat(32)}` as `0x${string}`,
            v: 28 as const
          },
          nonce: 2,
          rawHex: '0x01' as const,
          agentAddress: AGENT
        };
      }),
      predictionsSignUserAction: jest.fn(),
      predictionsSignBurnerEvmOp: jest.fn()
    };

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

    const fetchMaxBuilderFee = jest.fn(async () => 0);
    const infoClient = {
      fetchMaxBuilderFee,
      fetchFrontendOpenOrders: jest.fn(async () => {
        throw new Error('HTTP 503');
      }),
      fetchUserFillsByTime: jest.fn(async () => [])
    } as unknown as Hip4InfoClient;

    let failOrder = false;
    const fetchImpl = jest.fn(async () => {
      if (failOrder) throw new Error('network timeout');
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 1 } }] } } })
      } as Response;
    }) as unknown as typeof fetch;

    const exchange = buildHip4ExchangeClient({
      apiUrl: 'https://api.example',
      signer,
      infoClient,
      fetchImpl,
      storage
    });

    await exchange.placeOrder({
      accountPublicKey: 'pk1',
      burnerIndex: 1,
      burnerAddress: BURNER,
      outcomeId: 5,
      side: 0,
      isBuy: true,
      price: '0.62',
      shares: '10',
      tif: 'Gtc',
      closeOnly: false,
      builder: { address: BUILDER, feeBps: 5 }
    });
    expect(fetchMaxBuilderFee).toHaveBeenCalledWith(BURNER, BUILDER);
    expect(signedActions[0]?.builder).toBeUndefined();

    failOrder = true;
    const cloid = `0x${'ab'.repeat(16)}` as const;
    await expect(
      exchange.placeOrder({
        accountPublicKey: 'pk1',
        burnerIndex: 1,
        burnerAddress: BURNER,
        outcomeId: 5,
        side: 0,
        isBuy: true,
        price: '0.62',
        shares: '10',
        tif: 'Gtc',
        closeOnly: false,
        cloid
      })
    ).rejects.toMatchObject({ code: 'NETWORK' });
    const journal = (storageData['predictions_pending_cloids_v1'] as Array<{ cloid: string }>) ?? [];
    expect(journal.some(entry => entry.cloid === cloid)).toBe(true);
  });

  it('preserves explicit pre-dispatch errors on user actions without flattening to UNKNOWN', async () => {
    const signer: PredictionsSignerPort = {
      predictionsListBurners: jest.fn(async () => []),
      predictionsCreateBurner: jest.fn(),
      predictionsRenameBurner: jest.fn(),
      predictionsRestoreBurners: jest.fn(),
      predictionsPreviewBurnerAddresses: jest.fn(),
      predictionsEnsureAgent: jest.fn(),
      predictionsMarkAgentApproved: jest.fn(),
      predictionsSignL1Action: jest.fn(),
      predictionsSignUserAction: jest.fn(async () => {
        throw new Error('User rejected request');
      }),
      predictionsSignBurnerEvmOp: jest.fn()
    };

    const exchange = buildHip4ExchangeClient({
      apiUrl: 'https://api.example',
      signer,
      infoClient: {} as Hip4InfoClient
    });

    await expect(exchange.withdraw3('mainnet', 'pk1', 0, BURNER, '25')).rejects.toThrow('User rejected request');
  });

  it('rejects null/primitive envelopes, preserves object error details, rotates expired agent, and reconciles pending CLOIDs', async () => {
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

    const pendingCloid = `0x${'cd'.repeat(16)}` as const;
    const staleCloid = `0x${'ef'.repeat(16)}` as const;
    const storageData: Record<string, unknown> = {
      predictions_pending_cloids_v1: [
        { coin: '#50', asset: 100_000_050, user: BURNER.toLowerCase(), cloid: pendingCloid, submittedAt: 86_399_000 },
        { coin: '#50', asset: 100_000_050, user: BURNER.toLowerCase(), cloid: staleCloid, submittedAt: 0 }
      ]
    };
    const storage = {
      get: async (keys: string[]) =>
        Object.fromEntries(keys.filter(k => k in storageData).map(k => [k, storageData[k]])),
      set: async (items: Record<string, unknown>) => {
        Object.assign(storageData, items);
      },
      remove: async () => {}
    };

    const infoClient = {
      fetchMaxBuilderFee: jest.fn(async () => 0),
      fetchFrontendOpenOrders: jest.fn(async () => [
        { coin: '#50', side: 'B', limitPx: '0.5', sz: '10', origSz: '10', oid: 5, timestamp: 1, cloid: pendingCloid }
      ]),
      fetchUserFillsByTime: jest.fn(async () => [])
    } as unknown as Hip4InfoClient;

    let callNum = 0;
    const fetchImpl = jest.fn(async () => {
      callNum += 1;
      if (callNum === 1) {
        // Non-object envelope from approveAgent
        return { ok: true, status: 200, text: async () => 'null' } as Response;
      }
      if (callNum === 2) {
        // Approve agent succeeds on second try
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ status: 'ok', response: { type: 'default' } })
        } as Response;
      }
      if (callNum === 3) {
        // L1 action fails with object response specifying expired API wallet -> triggers agent rotation retry
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ status: 'err', response: { error: 'User or API Wallet does not exist' } })
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 9 } }] } } })
      } as Response;
    }) as unknown as typeof fetch;

    const exchange = buildHip4ExchangeClient({
      apiUrl: 'https://api.example',
      signer,
      infoClient,
      fetchImpl,
      storage,
      now: () => 86_400_000
    });

    await expect(exchange.ensureAgentApproved('pk1', 0)).rejects.toThrow('Invalid Hyperliquid exchange response');
    const orderRes = await exchange.placeOrder({
      accountPublicKey: 'pk1',
      burnerIndex: 0,
      burnerAddress: BURNER,
      outcomeId: 5,
      side: 0,
      isBuy: true,
      price: '0.5',
      shares: '10',
      tif: 'Gtc',
      closeOnly: false
    });
    expect(orderRes).toMatchObject({ ok: true, statuses: [{ resting: { oid: 9 } }] });
    expect(signer.predictionsEnsureAgent).toHaveBeenCalledWith('pk1', 0, { forceRotate: true });

    const rec = await exchange.reconcilePendingOrders!(BURNER);
    expect(rec.matched).toContain(pendingCloid);
    expect(rec.remaining).toBe(0);
  });
});
