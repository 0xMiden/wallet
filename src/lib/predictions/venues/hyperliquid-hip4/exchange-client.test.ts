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
      network: 'mainnet',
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

    const reopened = buildHip4ExchangeClient({
      apiUrl: 'https://new-endpoint.example',
      network: 'mainnet',
      signer,
      infoClient,
      fetchImpl,
      storage
    });
    const retryOrder = {
      accountPublicKey: 'pk1',
      burnerIndex: 1,
      burnerAddress: BURNER,
      outcomeId: 5,
      side: 0,
      isBuy: true,
      price: '0.62',
      shares: '10',
      tif: 'Gtc',
      closeOnly: false
    } as const;
    failOrder = false;
    const dispatchCount = jest.mocked(fetchImpl).mock.calls.length;
    await expect(reopened.placeOrder(retryOrder)).rejects.toMatchObject({
      message: 'A previous order for this burner is still pending'
    });
    expect(fetchImpl).toHaveBeenCalledTimes(dispatchCount);

    jest
      .mocked(infoClient.fetchFrontendOpenOrders)
      .mockResolvedValueOnce([
        { cloid, oid: 1 } as Awaited<ReturnType<typeof infoClient.fetchFrontendOpenOrders>>[number]
      ]);
    await expect(reopened.reconcilePendingOrders!(BURNER)).resolves.toMatchObject({ matched: [cloid] });
    await expect(reopened.placeOrder(retryOrder)).resolves.toMatchObject({ ok: true });

    const afterReconciliation = jest.mocked(fetchImpl).mock.calls.length;
    storageData['predictions_pending_cloids_v1'] = 'invalid stored data';
    await expect(reopened.placeOrder(retryOrder)).rejects.toThrow('Stored Predictions order journal is invalid');
    expect(fetchImpl).toHaveBeenCalledTimes(afterReconciliation);
    expect(storageData['predictions_pending_cloids_v1']).toBe('invalid stored data');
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

    const fetchImpl = jest.fn() as unknown as typeof fetch;
    const exchange = buildHip4ExchangeClient({
      apiUrl: 'https://api.example',
      signer,
      infoClient: {} as Hip4InfoClient,
      fetchImpl
    });

    await expect(exchange.withdraw3('mainnet', 'pk1', 0, BURNER, '25')).rejects.toMatchObject({
      code: 'USER_REJECTED',
      message: 'User rejected request'
    });
    expect(fetchImpl).not.toHaveBeenCalled();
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
    const rec = await exchange.reconcilePendingOrders!(BURNER);
    expect(rec.matched).toContain(pendingCloid);
    expect(rec.remaining).toBe(0);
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
  });

  it('prunes expired CLOIDs inside reconcilePendingOrders directly without calling placeOrder', async () => {
    const signer: PredictionsSignerPort = {
      predictionsListBurners: jest.fn(async () => []),
      predictionsCreateBurner: jest.fn(),
      predictionsRenameBurner: jest.fn(),
      predictionsRestoreBurners: jest.fn(),
      predictionsPreviewBurnerAddresses: jest.fn(),
      predictionsEnsureAgent: jest.fn(),
      predictionsMarkAgentApproved: jest.fn(),
      predictionsSignL1Action: jest.fn(),
      predictionsSignUserAction: jest.fn(),
      predictionsSignBurnerEvmOp: jest.fn()
    };
    const pendingCloid = `0x${'ab'.repeat(16)}` as const;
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
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserFillsByTime: jest.fn(async () => [])
    } as unknown as Hip4InfoClient;

    const exchange = buildHip4ExchangeClient({
      apiUrl: 'https://api.example',
      signer,
      infoClient,
      storage,
      now: () => 86_400_000
    });

    const rec = await exchange.reconcilePendingOrders!(BURNER);
    expect(rec.matched).toEqual([]);
    expect(rec.remaining).toBe(1);
    const saved = storageData['predictions_pending_cloids_v1'] as Array<{ cloid: string }>;
    expect(saved.map(e => e.cloid)).toEqual([pendingCloid]);
  });

  it('drops unsent CLOID on pre-dispatch approveAgent 429 while retaining & reconciling post-dispatch WKWebView/408/null failures', async () => {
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

    const storageData: Record<string, unknown> = {};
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
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserFillsByTime: jest.fn(async () => [])
    } as unknown as Hip4InfoClient;

    // 1. Pre-dispatch HTTP 429 during approveAgent: surfaces RATE_LIMITED, clears unsent CLOID, never reconciles openOrders/fills.
    const rateLimitedFetch = jest.fn(
      async () => ({ ok: false, status: 429, text: async () => 'Too Many Requests' }) as Response
    ) as unknown as typeof fetch;
    const pre429Exchange = buildHip4ExchangeClient({
      apiUrl: 'https://api.example',
      signer,
      infoClient,
      fetchImpl: rateLimitedFetch,
      storage
    });
    const unsentCloid = `0x${'aa'.repeat(16)}` as const;
    await expect(
      pre429Exchange.placeOrder({
        accountPublicKey: 'pk1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        outcomeId: 5,
        side: 0,
        isBuy: true,
        price: '0.5',
        shares: '10',
        tif: 'Gtc',
        closeOnly: false,
        cloid: unsentCloid
      })
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', retryable: true });
    expect(((storageData['predictions_pending_cloids_v1'] as Array<{ cloid: string }>) ?? []).length).toBe(0);
    expect(infoClient.fetchFrontendOpenOrders).not.toHaveBeenCalled();
    expect(infoClient.fetchUserFillsByTime).not.toHaveBeenCalled();

    // 2. Post-dispatch TypeError('Load failed'), HTTP 408, and 'null' envelope classify as NETWORK, reconcile, and retain CLOID.
    (signer.predictionsEnsureAgent as jest.Mock).mockResolvedValueOnce({ agentAddress: AGENT, alreadyApproved: true });
    (signer.predictionsEnsureAgent as jest.Mock).mockResolvedValueOnce({ agentAddress: AGENT, alreadyApproved: true });
    (signer.predictionsEnsureAgent as jest.Mock).mockResolvedValueOnce({ agentAddress: AGENT, alreadyApproved: true });

    let postAttempt = 0;
    const postFetch = jest.fn(async () => {
      postAttempt += 1;
      if (postAttempt === 1) throw new TypeError('Load failed');
      if (postAttempt === 2) return { ok: false, status: 408, text: async () => 'Request Timeout' } as Response;
      return { ok: true, status: 200, text: async () => 'null' } as Response;
    }) as unknown as typeof fetch;
    const postExchange = buildHip4ExchangeClient({
      apiUrl: 'https://api.example',
      signer,
      infoClient,
      fetchImpl: postFetch,
      storage
    });

    const cloids = [`0x${'10'.repeat(16)}` as const, `0x${'20'.repeat(16)}` as const, `0x${'30'.repeat(16)}` as const];
    for (const [index, c] of cloids.entries()) {
      await expect(
        postExchange.placeOrder({
          accountPublicKey: 'pk1',
          burnerIndex: index,
          burnerAddress: `0x${String(index + 1).repeat(40)}`,
          outcomeId: 5,
          side: 0,
          isBuy: true,
          price: '0.5',
          shares: '10',
          tif: 'Gtc',
          closeOnly: false,
          cloid: c
        })
      ).rejects.toMatchObject({ code: 'NETWORK' });
    }
    expect(infoClient.fetchFrontendOpenOrders).toHaveBeenCalledTimes(3);
    expect(infoClient.fetchUserFillsByTime).toHaveBeenCalledTimes(3);
    const retained = (storageData['predictions_pending_cloids_v1'] as Array<{ cloid: string }>) ?? [];
    for (const c of cloids) {
      expect(retained.some(e => e.cloid === c)).toBe(true);
    }
  });

  it('retains CLOID on post-dispatch 429 and SyntaxError, and normalizes pre/post-dispatch user action errors', async () => {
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
      predictionsSignUserAction: jest
        .fn()
        .mockRejectedValueOnce(new TypeError('Load failed'))
        .mockImplementationOnce(async (_pk, _idx, draft) => ({
          action: draft,
          nonce: 3,
          signature: {
            r: `0x${'55'.repeat(32)}` as `0x${string}`,
            s: `0x${'66'.repeat(32)}` as `0x${string}`,
            v: 27 as const
          }
        })),
      predictionsSignBurnerEvmOp: jest.fn()
    };

    const storageData: Record<string, unknown> = {};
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
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserFillsByTime: jest.fn(async () => [])
    } as unknown as Hip4InfoClient;

    let attempt = 0;
    const fetchImpl = jest.fn(async () => {
      attempt += 1;
      if (attempt === 1) return { ok: false, status: 429, text: async () => 'Too Many Requests' } as Response;
      if (attempt === 2) return { ok: true, status: 200, text: async () => '{' } as Response;
      throw new TypeError('Load failed');
    }) as unknown as typeof fetch;

    const exchange = buildHip4ExchangeClient({
      apiUrl: 'https://api.example',
      signer,
      infoClient,
      fetchImpl,
      storage
    });

    const cloid429 = `0x${'41'.repeat(16)}` as const;
    await expect(
      exchange.placeOrder({
        accountPublicKey: 'pk1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        outcomeId: 5,
        side: 0,
        isBuy: true,
        price: '0.5',
        shares: '10',
        tif: 'Gtc',
        closeOnly: false,
        cloid: cloid429
      })
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', retryable: true });

    const cloidSyntax = `0x${'42'.repeat(16)}` as const;
    await expect(
      exchange.placeOrder({
        accountPublicKey: 'pk1',
        burnerIndex: 1,
        burnerAddress: AGENT,
        outcomeId: 5,
        side: 0,
        isBuy: true,
        price: '0.5',
        shares: '10',
        tif: 'Gtc',
        closeOnly: false,
        cloid: cloidSyntax
      })
    ).rejects.toMatchObject({ code: 'NETWORK', retryable: true });

    expect(infoClient.fetchFrontendOpenOrders).toHaveBeenCalledTimes(2);
    expect(infoClient.fetchUserFillsByTime).toHaveBeenCalledTimes(2);
    const retained = (storageData['predictions_pending_cloids_v1'] as Array<{ cloid: string }>) ?? [];
    expect(retained.map(e => e.cloid)).toEqual([cloid429, cloidSyntax]);

    // Pre-dispatch Load failed in user action downgrades to UNKNOWN; post-dispatch Load failed stays NETWORK.
    await expect(exchange.withdraw3('mainnet', 'pk1', 0, BURNER, '25')).rejects.toMatchObject({
      code: 'UNKNOWN',
      retryable: false
    });
    await expect(exchange.withdraw3('mainnet', 'pk1', 0, BURNER, '25')).rejects.toMatchObject({
      code: 'NETWORK',
      retryable: true
    });
  });
});
