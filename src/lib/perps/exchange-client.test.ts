import type { Address, Hex } from 'viem';

import { PERPS_PENDING_CLOIDS_STORAGE_KEY } from './config';
import { buildPerpsExchangeClient } from './exchange-client';
import { buildPerpsInfoClient } from './info-client';
import type { PerpsSignerPort } from './signing';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const AGENT: Address = '0x2222222222222222222222222222222222222222';
const BUILDER: Address = '0x3333333333333333333333333333333333333333';
const ACC = 'mm1account';

function createMemoryStorage() {
  const data: Record<string, unknown> = {};
  return {
    get: async (keys: string[]) => {
      const out: Record<string, unknown> = {};
      for (const k of keys) if (k in data) out[k] = data[k];
      return out;
    },
    set: async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) delete data[k];
    }
  };
}

const jsonRes = (body: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body)
  }) as unknown as Response;

function makeSigner(overrides: Partial<PerpsSignerPort> = {}): PerpsSignerPort {
  return {
    perpsListBurners: jest.fn(async () => [{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]),
    perpsCreateBurner: jest.fn(),
    perpsRenameBurner: jest.fn(),
    perpsRestoreBurners: jest.fn(),
    perpsPreviewBurnerAddresses: jest.fn(),
    perpsEnsureAgent: jest.fn(async (_acc, _idx, opts) => ({
      agentAddress: AGENT,
      approveAgentAction: { type: 'approveAgent' as const, agentAddress: AGENT, nonce: opts?.forceRotate ? 2 : 1 },
      signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
      nonce: opts?.forceRotate ? 2 : 1,
      alreadyApproved: !opts?.forceRotate ? false : false
    })),
    perpsMarkAgentApproved: jest.fn(async () => {}),
    perpsSignL1Action: jest.fn(async () => ({
      signature: { r: `0x${'33'.repeat(32)}` as Hex, s: `0x${'44'.repeat(32)}` as Hex, v: 27 as const },
      nonce: 10,
      rawHex: '0x01' as Hex,
      agentAddress: AGENT
    })),
    perpsSignUserAction: jest.fn(async (_acc, _idx, action) => ({
      action,
      signature: { r: `0x${'55'.repeat(32)}` as Hex, s: `0x${'66'.repeat(32)}` as Hex, v: 27 as const },
      nonce: 11,
      rawHex: '0x02' as Hex,
      burnerAddress: BURNER
    })),
    perpsSignBurnerEvmOp: jest.fn(),
    ...overrides
  };
}

describe('perps exchange-client', () => {
  it('bootstraps approveAgent once, reconciles ambiguous timeout via cloid, and avoids duplicate order', async () => {
    let timedOutOnce = false;
    let recordedCloid: string | undefined;
    const storage = createMemoryStorage();
    const signer = makeSigner();

    const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/exchange')) {
        if (body.action.type === 'approveAgent') {
          return jsonRes({ status: 'ok', response: { type: 'default' } });
        }
        if (body.action.type === 'order') {
          recordedCloid = body.action.orders[0].c;
          if (!timedOutOnce) {
            timedOutOnce = true;
            throw new Error('Request timed out');
          }
          return jsonRes({ status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 99 } }] } } });
        }
      }
      if (url.endsWith('/info')) {
        if (body.type === 'frontendOpenOrders') {
          return jsonRes([
            {
              coin: 'BTC',
              side: 'B',
              limitPx: '95000',
              sz: '0.01',
              oid: 99,
              timestamp: 100,
              origSz: '0.01',
              cloid: recordedCloid
            }
          ]);
        }
        if (body.type === 'userFillsByTime') {
          return jsonRes([]);
        }
      }
      return jsonRes({});
    });

    const infoClient = buildPerpsInfoClient({
      apiUrl: 'https://hl.test',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const exchangeClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient,
      signer,
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    const res = await exchangeClient.placeOrder({
      accountPublicKey: ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: true,
          price: '95000',
          size: '0.01',
          reduceOnly: false,
          orderType: { limit: { tif: 'Gtc' } }
        }
      ]
    });

    expect(res.reconciled).toBe(true);
    expect(signer.perpsMarkAgentApproved).toHaveBeenCalledWith(ACC, 0, AGENT);
    // Must only submit the L1 order ONCE (reconciled instead of blind retry)
    const orderPosts = fetchMock.mock.calls.filter(
      ([u, i]) => u.endsWith('/exchange') && JSON.parse(String(i?.body)).action.type === 'order'
    );
    expect(orderPosts).toHaveLength(1);
    const pending = await exchangeClient.reconcilePendingOrders(BURNER);
    expect(pending.remaining).toBe(0);
  });

  it('auto-rotates expired agent once on User or API Wallet error and omits builder on reduceOnly closes', async () => {
    const storage = createMemoryStorage();
    const signer = makeSigner({
      perpsEnsureAgent: jest.fn(async (_acc, _idx, opts) => ({
        agentAddress: AGENT,
        approveAgentAction: { type: 'approveAgent' as const, agentAddress: AGENT, nonce: opts?.forceRotate ? 2 : 1 },
        signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
        nonce: opts?.forceRotate ? 2 : 1,
        alreadyApproved: !opts?.forceRotate
      }))
    });

    let firstOrderRejected = false;
    const sentActions: Array<Record<string, unknown>> = [];
    const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/exchange')) {
        sentActions.push(body.action);
        if (body.action.type === 'approveAgent') {
          return jsonRes({ status: 'ok', response: { type: 'default' } });
        }
        if (body.action.type === 'order' && !firstOrderRejected) {
          firstOrderRejected = true;
          return jsonRes({ status: 'err', response: 'User or API Wallet does not exist' });
        }
        return jsonRes({
          status: 'ok',
          response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.01', avgPx: '94000', oid: 77 } }] } }
        });
      }
      if (url.endsWith('/info') && body.type === 'maxBuilderFee') {
        return jsonRes(0);
      }
      return jsonRes([]);
    });

    const infoClient = buildPerpsInfoClient({
      apiUrl: 'https://hl.test',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const exchangeClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient,
      signer,
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    await exchangeClient.placeOrder({
      accountPublicKey: ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: false,
          price: '94000',
          size: '0.01',
          reduceOnly: true,
          orderType: { limit: { tif: 'Ioc' } }
        }
      ],
      builder: { address: BUILDER, feeBps: 5 }
    });

    expect(signer.perpsEnsureAgent).toHaveBeenCalledWith(ACC, 0, { forceRotate: true });
    const finalOrder = sentActions.filter(a => a.type === 'order').pop()!;
    expect(finalOrder.builder).toBeUndefined();
  });

  it('retains pending CLOIDs on unresolved NETWORK and RATE_LIMITED errors for later reconcilePendingOrders', async () => {
    const storage = createMemoryStorage();
    const signer = makeSigner();
    let mode: 'network-open-throws' | 'rate-limit-open-empty' | 'open-settled' = 'network-open-throws';
    const seenCloids: Hex[] = [];

    const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/info') && body.type === 'extraAgents') {
        return jsonRes([{ address: AGENT, name: 'miden-perps-0', validUntil: Date.now() + 3_600_000 }]);
      }
      if (url.endsWith('/info') && body.type === 'maxBuilderFee') {
        return jsonRes(0);
      }
      if (url.endsWith('/info') && body.type === 'frontendOpenOrders') {
        if (mode === 'network-open-throws') {
          throw new Error('info endpoint unavailable');
        }
        if (mode === 'rate-limit-open-empty') {
          return jsonRes([]);
        }
        return jsonRes(seenCloids.map((cloid, idx) => ({ oid: 500 + idx, cloid, coin: 'BTC', side: 'B' })));
      }
      if (url.endsWith('/exchange')) {
        if (body.action.type === 'approveAgent') {
          return jsonRes({ status: 'ok', response: { type: 'default' } });
        }
        if (body.action.type === 'order') {
          const cloid = body.action.orders?.[0]?.c as Hex;
          if (cloid && !seenCloids.includes(cloid)) seenCloids.push(cloid);
          if (mode === 'network-open-throws') {
            throw new Error('network socket hang up');
          }
          return jsonRes({ error: '429 Too Many Requests' }, 429);
        }
      }
      return jsonRes([]);
    });

    const infoClient = buildPerpsInfoClient({
      apiUrl: 'https://hl.test',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const exchangeClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient,
      signer,
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    await expect(
      exchangeClient.placeOrder({
        accountPublicKey: ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        orders: [
          {
            asset: 0,
            coin: 'BTC',
            isBuy: true,
            price: '95000',
            size: '0.01',
            reduceOnly: false,
            orderType: { limit: { tif: 'Gtc' } }
          }
        ]
      })
    ).rejects.toThrow();

    const afterNetwork = (await storage.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]))[PERPS_PENDING_CLOIDS_STORAGE_KEY] as
      | Array<{ cloid: Hex }>
      | undefined;
    expect(afterNetwork).toHaveLength(1);

    mode = 'rate-limit-open-empty';
    await expect(
      exchangeClient.placeOrder({
        accountPublicKey: ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        orders: [
          {
            asset: 0,
            coin: 'BTC',
            isBuy: false,
            price: '96000',
            size: '0.01',
            reduceOnly: false,
            orderType: { limit: { tif: 'Gtc' } }
          }
        ]
      })
    ).rejects.toThrow();

    const afterRateLimit = (await storage.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]))[PERPS_PENDING_CLOIDS_STORAGE_KEY] as
      | Array<{ cloid: Hex }>
      | undefined;
    expect(afterRateLimit).toHaveLength(2);

    mode = 'open-settled';
    const reconciled = await exchangeClient.reconcilePendingOrders(BURNER);
    expect(reconciled).toEqual({ matched: seenCloids, remaining: 0 });
    const afterReconcile = await storage.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]);
    expect(afterReconcile[PERPS_PENDING_CLOIDS_STORAGE_KEY]).toBeUndefined();
  });

  it('clears only matched CLOIDs on partial normalTpsl reconciliation match', async () => {
    const storage = createMemoryStorage();
    const signer = makeSigner();
    let legCloids: Hex[] = [];

    const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/info') && body.type === 'extraAgents') {
        return jsonRes([{ address: AGENT, name: 'miden-perps-0', validUntil: Date.now() + 3_600_000 }]);
      }
      if (url.endsWith('/info') && body.type === 'maxBuilderFee') {
        return jsonRes(0);
      }
      if (url.endsWith('/info') && body.type === 'frontendOpenOrders') {
        return jsonRes(legCloids.length > 0 ? [{ oid: 88, cloid: legCloids[0], coin: 'BTC', side: 'B' }] : []);
      }
      if (url.endsWith('/exchange')) {
        if (body.action.type === 'approveAgent') {
          return jsonRes({ status: 'ok', response: { type: 'default' } });
        }
        if (body.action.type === 'order') {
          legCloids = (body.action.orders as Array<{ c: Hex }>).map(o => o.c);
          throw new Error('network timeout');
        }
      }
      return jsonRes([]);
    });

    const infoClient = buildPerpsInfoClient({
      apiUrl: 'https://hl.test',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const exchangeClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient,
      signer,
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    const res = await exchangeClient.placeOrder({
      accountPublicKey: ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      grouping: 'normalTpsl',
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: true,
          price: '95000',
          size: '0.01',
          reduceOnly: false,
          orderType: { limit: { tif: 'Gtc' } }
        },
        {
          asset: 0,
          coin: 'BTC',
          isBuy: false,
          price: '99000',
          size: '0.01',
          reduceOnly: true,
          orderType: { limit: { tif: 'Gtc' } }
        }
      ]
    });

    expect(res.reconciled).toBe(true);
    expect(legCloids).toHaveLength(2);
    const remaining = (await storage.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]))[PERPS_PENDING_CLOIDS_STORAGE_KEY] as
      | Array<{ cloid: Hex }>
      | undefined;
    expect(remaining?.map(r => r.cloid)).toEqual([legCloids[1]]);
  });

  it('serializes CLOID journal read-modify-write and shares perps-agent lock across sendL1WithAgentRecovery', async () => {
    const backing = createMemoryStorage();
    const slowStorage = {
      async get(keys: string[]) {
        await new Promise(r => setTimeout(r, 15));
        return backing.get(keys);
      },
      async set(values: Record<string, unknown>) {
        await new Promise(r => setTimeout(r, 15));
        return backing.set(values);
      },
      async remove(keys: string[]) {
        await new Promise(r => setTimeout(r, 15));
        return backing.remove(keys);
      }
    };

    const agentEvents: string[] = [];
    let releaseFirstAgent!: () => void;
    let firstAgentCall = true;
    const signer = makeSigner({
      perpsEnsureAgent: jest.fn(async () => {
        if (firstAgentCall) {
          firstAgentCall = false;
          agentEvents.push('ensure-1-start');
          await new Promise<void>(r => {
            releaseFirstAgent = r;
          });
          agentEvents.push('ensure-1-end');
        } else {
          agentEvents.push('ensure-2');
        }
        return {
          agentAddress: AGENT,
          approveAgentAction: { type: 'approveAgent' as const, agentAddress: AGENT, nonce: 1 },
          signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
          nonce: 1,
          alreadyApproved: false
        };
      })
    });

    const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/info') && body.type === 'extraAgents') {
        return jsonRes([]);
      }
      if (url.endsWith('/info') && body.type === 'maxBuilderFee') {
        return jsonRes(0);
      }
      if (url.endsWith('/info') && body.type === 'frontendOpenOrders') {
        return jsonRes([]);
      }
      if (url.endsWith('/exchange')) {
        if (body.action.type === 'approveAgent') {
          return jsonRes({ status: 'ok', response: { type: 'default' } });
        }
        if (body.action.type === 'order') {
          throw new Error('network down');
        }
      }
      return jsonRes([]);
    });

    const infoClient = buildPerpsInfoClient({
      apiUrl: 'https://hl.test',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const exchangeClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient,
      signer,
      storage: slowStorage,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    // Hold perps-agent:ACC:0 via ensureAgentApproved; concurrent placeOrder on burnerIndex 0 must wait.
    const agentBoot = exchangeClient.ensureAgentApproved(ACC, 0);
    await new Promise(r => setTimeout(r, 10));
    const sameAgentOrder = exchangeClient
      .placeOrder({
        accountPublicKey: ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        orders: [
          {
            asset: 0,
            coin: 'ETH',
            isBuy: true,
            price: '3000',
            size: '0.1',
            reduceOnly: false,
            orderType: { limit: { tif: 'Gtc' } }
          }
        ]
      })
      .catch(() => 'failed');

    // Wait past slowStorage.get+set (30ms) so sameAgentOrder reaches sendL1WithAgentRecovery.
    await new Promise(r => setTimeout(r, 60));
    try {
      expect(agentEvents).toEqual(['ensure-1-start']);
    } finally {
      releaseFirstAgent();
    }
    await Promise.all([agentBoot, sameAgentOrder]);
    expect(agentEvents).toEqual(['ensure-1-start', 'ensure-1-end', 'ensure-2']);

    // Concurrent failed orders on distinct perps-tx locks must serialize RMW on PERPS_PENDING_CLOIDS_STORAGE_KEY.
    await backing.remove([PERPS_PENDING_CLOIDS_STORAGE_KEY]);
    await Promise.all([
      exchangeClient
        .placeOrder({
          accountPublicKey: ACC,
          burnerIndex: 1,
          burnerAddress: BURNER,
          orders: [
            {
              asset: 0,
              coin: 'BTC',
              isBuy: true,
              price: '95000',
              size: '0.01',
              reduceOnly: false,
              orderType: { limit: { tif: 'Gtc' } }
            }
          ]
        })
        .catch(() => undefined),
      exchangeClient
        .placeOrder({
          accountPublicKey: ACC,
          burnerIndex: 2,
          burnerAddress: BURNER,
          orders: [
            {
              asset: 0,
              coin: 'ETH',
              isBuy: true,
              price: '3000',
              size: '0.1',
              reduceOnly: false,
              orderType: { limit: { tif: 'Gtc' } }
            }
          ]
        })
        .catch(() => undefined)
    ]);

    const stored = (await backing.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]))[PERPS_PENDING_CLOIDS_STORAGE_KEY] as
      | Array<{ cloid: Hex }>
      | undefined;
    expect(stored).toHaveLength(2);
  });

  it('clears pending CLOIDs on definitive non-ambiguous order rejection', async () => {
    const storage = createMemoryStorage();
    const signer = makeSigner();

    const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/info') && body.type === 'extraAgents') {
        return jsonRes([{ address: AGENT, name: 'miden-perps-0', validUntil: Date.now() + 3_600_000 }]);
      }
      if (url.endsWith('/info') && body.type === 'maxBuilderFee') {
        return jsonRes(0);
      }
      if (url.endsWith('/exchange')) {
        if (body.action.type === 'approveAgent') {
          return jsonRes({ status: 'ok', response: { type: 'default' } });
        }
        if (body.action.type === 'order') {
          return jsonRes({
            status: 'ok',
            response: { type: 'order', data: { statuses: [{ error: 'Insufficient margin to open order' }] } }
          });
        }
      }
      return jsonRes([]);
    });

    const infoClient = buildPerpsInfoClient({
      apiUrl: 'https://hl.test',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const exchangeClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient,
      signer,
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    await expect(
      exchangeClient.placeOrder({
        accountPublicKey: ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        orders: [
          {
            asset: 0,
            coin: 'BTC',
            isBuy: true,
            price: '95000',
            size: '0.01',
            reduceOnly: false,
            orderType: { limit: { tif: 'Gtc' } }
          }
        ]
      })
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_MARGIN' });

    const stored = await storage.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]);
    expect(stored[PERPS_PENDING_CLOIDS_STORAGE_KEY]).toBeUndefined();
  });

  it('acquires perps-agent lock on forceRotate recovery and serializes reconcilePendingOrders with placeOrder', async () => {
    const backing = createMemoryStorage();
    const slowStorage = {
      async get(keys: string[]) {
        await new Promise(r => setTimeout(r, 15));
        return backing.get(keys);
      },
      async set(values: Record<string, unknown>) {
        await new Promise(r => setTimeout(r, 15));
        return backing.set(values);
      },
      async remove(keys: string[]) {
        await new Promise(r => setTimeout(r, 15));
        return backing.remove(keys);
      }
    };

    const agentEvents: string[] = [];
    let releaseExternalAgent!: () => void;
    let holdExternalEnsure = false;
    let firstOrderRejected = false;
    let openOrdersReady = false;
    let holdOpenOrders = false;
    let openOrdersEntered = false;
    let releaseOpenOrders: () => void = () => {};
    const seenCloids: Hex[] = [];

    const signer = makeSigner({
      perpsEnsureAgent: jest.fn(async (_acc, _idx, opts) => {
        if (opts?.forceRotate) {
          agentEvents.push('force-rotate');
          return {
            agentAddress: AGENT,
            approveAgentAction: { type: 'approveAgent' as const, agentAddress: AGENT, nonce: 2 },
            signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
            nonce: 2,
            alreadyApproved: false
          };
        }
        if (holdExternalEnsure) {
          holdExternalEnsure = false;
          agentEvents.push('external-start');
          await new Promise<void>(r => {
            releaseExternalAgent = r;
          });
          agentEvents.push('external-end');
          return {
            agentAddress: AGENT,
            approveAgentAction: { type: 'approveAgent' as const, agentAddress: AGENT, nonce: 3 },
            signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
            nonce: 3,
            alreadyApproved: false
          };
        }
        if (agentEvents.length === 0) {
          agentEvents.push('initial-cached');
        }
        return {
          agentAddress: AGENT,
          approveAgentAction: { type: 'approveAgent' as const, agentAddress: AGENT, nonce: 1 },
          signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
          nonce: 1,
          alreadyApproved: true
        };
      })
    });

    const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/info') && body.type === 'maxBuilderFee') {
        return jsonRes(0);
      }
      if (url.endsWith('/info') && body.type === 'frontendOpenOrders') {
        if (holdOpenOrders) {
          holdOpenOrders = false;
          openOrdersEntered = true;
          await new Promise<void>(r => {
            releaseOpenOrders = r;
          });
        }
        return jsonRes(
          openOrdersReady ? seenCloids.slice(0, 1).map(cloid => ({ oid: 700, cloid, coin: 'BTC', side: 'B' })) : []
        );
      }
      if (url.endsWith('/exchange')) {
        if (body.action.type === 'approveAgent') {
          return jsonRes({ status: 'ok', response: { type: 'default' } });
        }
        if (body.action.type === 'order') {
          const cloid = body.action.orders?.[0]?.c as Hex;
          if (cloid && !seenCloids.includes(cloid)) seenCloids.push(cloid);
          if (!firstOrderRejected) {
            firstOrderRejected = true;
            // Hold external ensureAgentApproved on perps-agent:ACC:0 before returning agent-missing error.
            holdExternalEnsure = true;
            void exchangeClient.ensureAgentApproved(ACC, 0, undefined);
            await new Promise(r => setTimeout(r, 10));
            return jsonRes({ status: 'err', response: 'User or API Wallet does not exist' });
          }
          throw new Error('network timeout');
        }
      }
      return jsonRes([]);
    });

    const infoClient = buildPerpsInfoClient({
      apiUrl: 'https://hl.test',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const exchangeClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient,
      signer,
      storage: slowStorage,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    const orderPromise = exchangeClient.placeOrder({
      accountPublicKey: ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: true,
          price: '95000',
          size: '0.01',
          reduceOnly: false,
          orderType: { limit: { tif: 'Gtc' } }
        }
      ]
    });

    await new Promise(r => setTimeout(r, 80));
    try {
      expect(agentEvents).toEqual(['initial-cached', 'external-start']);
    } finally {
      releaseExternalAgent();
    }
    await expect(orderPromise).rejects.toThrow();
    expect(agentEvents).toEqual(['initial-cached', 'external-start', 'external-end', 'force-rotate']);

    // Now verify reconcilePendingOrders does NOT hold perps-cloid-journal across /info HTTP calls,
    // and preserves mid-flight CLOIDs appended by concurrent placeOrder.
    openOrdersReady = true;
    holdOpenOrders = true;
    const reconcilePromise = exchangeClient.reconcilePendingOrders(BURNER);
    await new Promise(r => setTimeout(r, 40));
    expect(openOrdersEntered).toBe(true);

    let secondOrderSettled = false;
    const secondOrderPromise = exchangeClient
      .placeOrder({
        accountPublicKey: ACC,
        burnerIndex: 1,
        burnerAddress: BURNER,
        orders: [
          {
            asset: 0,
            coin: 'ETH',
            isBuy: true,
            price: '3000',
            size: '0.1',
            reduceOnly: false,
            orderType: { limit: { tif: 'Gtc' } }
          }
        ]
      })
      .catch(() => undefined)
      .finally(() => {
        secondOrderSettled = true;
      });

    await new Promise(r => setTimeout(r, 120));
    try {
      expect(secondOrderSettled).toBe(true);
      const midFlight = (await backing.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]))[PERPS_PENDING_CLOIDS_STORAGE_KEY] as
        | Array<{ cloid: Hex }>
        | undefined;
      expect(midFlight?.map(e => e.cloid)).toEqual([seenCloids[0], seenCloids[1]]);
    } finally {
      holdOpenOrders = false;
      releaseOpenOrders();
    }

    const [reconcileResult] = await Promise.all([reconcilePromise, secondOrderPromise]);
    expect(reconcileResult).toEqual({ matched: [seenCloids[0]], remaining: 1 });
    const afterAll = (await backing.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]))[PERPS_PENDING_CLOIDS_STORAGE_KEY] as
      | Array<{ cloid: Hex }>
      | undefined;
    expect(afterAll?.map(e => e.cloid)).toEqual([seenCloids[1]]);
  });

  it('evicts verified-absent expired CLOIDs at TTL while preserving fresh, other-user, and unverified entries on /info errors', async () => {
    const storage = createMemoryStorage();
    const OTHER: Address = '0x9999999999999999999999999999999999999999';
    const TEN_MIN = 10 * 60_000;
    const baseNow = 1_700_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseNow);

    const matchedExpiredCloid = ('0x' + 'aa'.repeat(16)) as Hex;
    const absentAtTtlCloid = ('0x' + 'bb'.repeat(16)) as Hex;
    const nearTtlCloid = ('0x' + 'cc'.repeat(16)) as Hex;
    const otherUserExpiredCloid = ('0x' + 'dd'.repeat(16)) as Hex;

    await storage.set({
      [PERPS_PENDING_CLOIDS_STORAGE_KEY]: [
        {
          cloid: matchedExpiredCloid,
          accountPublicKey: ACC,
          burnerIndex: 0,
          user: BURNER,
          coin: 'BTC',
          submittedAt: baseNow - TEN_MIN - 5_000
        },
        {
          cloid: absentAtTtlCloid,
          accountPublicKey: ACC,
          burnerIndex: 0,
          user: BURNER,
          coin: 'ETH',
          submittedAt: baseNow - TEN_MIN
        },
        {
          cloid: nearTtlCloid,
          accountPublicKey: ACC,
          burnerIndex: 0,
          user: BURNER,
          coin: 'SOL',
          submittedAt: baseNow - TEN_MIN + 1
        },
        {
          cloid: otherUserExpiredCloid,
          accountPublicKey: ACC,
          burnerIndex: 1,
          user: OTHER,
          coin: 'BTC',
          submittedAt: baseNow - TEN_MIN - 60_000
        }
      ]
    });

    let failInfoPoll = true;
    const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/info') && body.type === 'frontendOpenOrders') {
        if (failInfoPoll) return jsonRes({ error: 'upstream 503' }, 503);
        return jsonRes([{ oid: 901, cloid: matchedExpiredCloid, coin: 'BTC', side: 'B' }]);
      }
      if (url.endsWith('/info') && body.type === 'userFillsByTime') {
        return jsonRes([]);
      }
      return jsonRes([]);
    });

    const infoClient = buildPerpsInfoClient({
      apiUrl: 'https://hl.test',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const exchangeClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient,
      signer: makeSigner(),
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    try {
      // Failed /info poll must reject without pruning unverified expired entries.
      await expect(exchangeClient.reconcilePendingOrders(BURNER)).rejects.toThrow();
      const afterFailedPoll = (await storage.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]))[
        PERPS_PENDING_CLOIDS_STORAGE_KEY
      ] as Array<{ cloid: Hex }>;
      expect(afterFailedPoll.map(e => e.cloid)).toEqual([
        matchedExpiredCloid,
        absentAtTtlCloid,
        nearTtlCloid,
        otherUserExpiredCloid
      ]);

      // Successful poll matches matchedExpiredCloid, evicts absentAtTtlCloid (>= TTL), preserves nearTtlCloid and OTHER user.
      failInfoPoll = false;
      await expect(exchangeClient.reconcilePendingOrders(BURNER)).resolves.toEqual({
        matched: [matchedExpiredCloid],
        remaining: 2
      });
      const afterCleanPoll = (await storage.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]))[
        PERPS_PENDING_CLOIDS_STORAGE_KEY
      ] as Array<{ cloid: Hex }>;
      expect(afterCleanPoll.map(e => e.cloid)).toEqual([nearTtlCloid, otherUserExpiredCloid]);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
