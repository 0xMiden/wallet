import type { Address, Hex } from 'viem';

import { PERPS_PENDING_CLOIDS_STORAGE_KEY } from './config';
import { PerpsError } from './errors';
import { buildPerpsExchangeClient } from './exchange-client';
import { isAmbiguousHyperliquidError } from './funding/adapter';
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

  it('halts abandoned placeOrder and withdraw3 writes after withPerpsMutex timeout without signing or posting /exchange', async () => {
    jest.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const fetchMock = jest.fn(async () =>
        jsonRes({ status: 'ok', response: { type: 'order', data: { statuses: [] } } })
      );
      const infoClient = {
        fetchFrontendOpenOrders: jest.fn(async () => []),
        fetchUserFillsByTime: jest.fn(async () => []),
        fetchMaxBuilderFee: jest.fn(async () => 0)
      } as unknown as ReturnType<typeof buildPerpsInfoClient>;

      let releaseEnsureAgent!: () => void;
      let releaseWithdrawSign!: () => void;
      const perpsSignL1Action = jest.fn(async () => ({
        signature: { r: `0x${'33'.repeat(32)}` as Hex, s: `0x${'44'.repeat(32)}` as Hex, v: 27 as const },
        nonce: 10,
        rawHex: '0x01' as Hex,
        agentAddress: AGENT
      }));
      const perpsEnsureAgent = jest.fn(
        () =>
          new Promise<{
            agentAddress: Address;
            approveAgentAction: { type: 'approveAgent'; agentAddress: Address; nonce: number };
            signature: { r: Hex; s: Hex; v: 27 };
            nonce: number;
            alreadyApproved: boolean;
          }>(resolve => {
            releaseEnsureAgent = () =>
              resolve({
                agentAddress: AGENT,
                approveAgentAction: { type: 'approveAgent', agentAddress: AGENT, nonce: 1 },
                signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
                nonce: 1,
                alreadyApproved: true
              });
          })
      );
      const perpsSignUserAction = jest.fn<
        ReturnType<PerpsSignerPort['perpsSignUserAction']>,
        Parameters<PerpsSignerPort['perpsSignUserAction']>
      >(
        (_acc, _idx, action) =>
          new Promise(resolve => {
            releaseWithdrawSign = () =>
              resolve({
                action,
                nonce: 20,
                signature: { r: `0x${'55'.repeat(32)}` as Hex, s: `0x${'66'.repeat(32)}` as Hex, v: 27 as const },
                rawHex: '0x02' as Hex,
                burnerAddress: BURNER
              });
          })
      );

      const client = buildPerpsExchangeClient({
        apiUrl: 'https://hl.test',
        infoClient,
        signer: makeSigner({ perpsEnsureAgent, perpsSignL1Action, perpsSignUserAction }),
        storage,
        fetchImpl: fetchMock as unknown as typeof fetch
      });

      const orderPromise = client.placeOrder({
        accountPublicKey: ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        orders: [
          {
            asset: 0,
            coin: 'BTC',
            isBuy: true,
            price: '100000',
            size: '0.01',
            reduceOnly: false,
            orderType: { limit: { tif: 'Gtc' } }
          }
        ]
      });
      // Advance just enough for storage queues to reach perpsEnsureAgent, then trip 15s mutex timeout.
      await Promise.all([expect(orderPromise).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      releaseEnsureAgent();
      await jest.advanceTimersByTimeAsync(10);
      expect(perpsSignL1Action).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();

      // Interactive withdraw3 without credential grants a 90s lock budget for Vault.verifyProtector (does not abort at 15s).
      let slowBiometricSettle!: () => void;
      const slowBiometricClient = buildPerpsExchangeClient({
        apiUrl: 'https://hl.test',
        infoClient,
        signer: makeSigner({
          perpsSignUserAction: jest.fn(
            (_acc, _idx, action) =>
              new Promise(resolve => {
                slowBiometricSettle = () =>
                  resolve({
                    action,
                    nonce: 20,
                    signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
                    rawHex: '0x01' as Hex,
                    burnerAddress: BURNER
                  });
              })
          )
        }),
        storage,
        fetchImpl: jest.fn(async () =>
          jsonRes({ status: 'ok', response: { type: 'default' } })
        ) as unknown as typeof fetch
      });
      const interactiveWd = slowBiometricClient.withdraw3('mainnet', ACC, 0, BURNER, BURNER, '10');
      let interactiveRejected = false;
      void interactiveWd.catch(() => {
        interactiveRejected = true;
      });
      await jest.advanceTimersByTimeAsync(20_000);
      expect(interactiveRejected).toBe(false);
      slowBiometricSettle();
      await expect(interactiveWd).resolves.toEqual({ status: 'ok', response: { type: 'default' } });

      // When stalling past 90s without credential, withdraw3 rejects with a non-ambiguous pre-dispatch PerpsError.
      const wdPromise = client.withdraw3('mainnet', ACC, 0, BURNER, BURNER, '10');
      await Promise.all([expect(wdPromise).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(90_050)]);
      releaseWithdrawSign();
      await jest.advanceTimersByTimeAsync(10);
      expect(fetchMock).not.toHaveBeenCalled();

      // With an explicit credential string, withdraw3 retains the 15s lock budget and maps lock timeout to non-ambiguous UNKNOWN.
      const wdCredPromise = client.withdraw3('mainnet', ACC, 0, BURNER, BURNER, '10', 'pw');
      await Promise.all([
        expect(wdCredPromise).rejects.toMatchObject({
          name: 'PerpsError',
          code: 'UNKNOWN',
          retryable: false,
          message: expect.stringMatching(/timed out/i)
        }),
        jest.advanceTimersByTimeAsync(15_050)
      ]);
      releaseWithdrawSign();
      await jest.advanceTimersByTimeAsync(10);
      expect(fetchMock).not.toHaveBeenCalled();

      // Stalling inside fetchMaxBuilderFee halts before addPendingCloids or perpsEnsureAgent.
      let releaseBuilderFee!: () => void;
      const slowBuilderInfoClient = {
        fetchFrontendOpenOrders: jest.fn(async () => []),
        fetchUserFillsByTime: jest.fn(async () => []),
        fetchMaxBuilderFee: jest.fn(
          () =>
            new Promise<number>(resolve => {
              releaseBuilderFee = () => resolve(1);
            })
        )
      } as unknown as ReturnType<typeof buildPerpsInfoClient>;
      const fastEnsure = jest.fn(async () => ({
        agentAddress: AGENT,
        approveAgentAction: { type: 'approveAgent' as const, agentAddress: AGENT, nonce: 1 },
        signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
        nonce: 1,
        alreadyApproved: true
      }));
      let releaseSignL1!: () => void;
      const slowSignL1 = jest.fn(
        () =>
          new Promise<{ signature: { r: Hex; s: Hex; v: 27 }; nonce: number; rawHex: Hex; agentAddress: Address }>(
            resolve => {
              releaseSignL1 = () =>
                resolve({
                  signature: { r: `0x${'33'.repeat(32)}` as Hex, s: `0x${'44'.repeat(32)}` as Hex, v: 27 as const },
                  nonce: 10,
                  rawHex: '0x01' as Hex,
                  agentAddress: AGENT
                });
            }
          )
      );
      const storage2 = createMemoryStorage();
      const storage2SetSpy = jest.spyOn(storage2, 'set');
      const client2 = buildPerpsExchangeClient({
        apiUrl: 'https://hl.test',
        infoClient: slowBuilderInfoClient,
        signer: makeSigner({ perpsEnsureAgent: fastEnsure, perpsSignL1Action: slowSignL1 }),
        storage: storage2,
        fetchImpl: fetchMock as unknown as typeof fetch
      });

      const builderOrder = client2.placeOrder({
        accountPublicKey: ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        builder: { address: BUILDER, feeBps: 1 },
        orders: [
          {
            asset: 0,
            coin: 'BTC',
            isBuy: true,
            price: '100000',
            size: '0.01',
            reduceOnly: false,
            orderType: { limit: { tif: 'Gtc' } }
          }
        ]
      });
      await Promise.all([expect(builderOrder).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      releaseBuilderFee();
      for (let i = 0; i < 25; i += 1) {
        await Promise.resolve();
      }
      await jest.advanceTimersByTimeAsync(10);
      expect(storage2SetSpy).not.toHaveBeenCalled();
      expect(await storage2.get([PERPS_PENDING_CLOIDS_STORAGE_KEY])).toEqual({});
      expect(fastEnsure).not.toHaveBeenCalled();

      // Remaining L1 & user actions propagate timeout signal cleanly and abort before POST /exchange.
      const slowSignUserDelay = jest.fn<
        ReturnType<PerpsSignerPort['perpsSignUserAction']>,
        Parameters<PerpsSignerPort['perpsSignUserAction']>
      >(async (_acc, _idx, action) => {
        await new Promise(resolve => setTimeout(resolve, 5_000));
        return {
          action,
          nonce: 21,
          signature: { r: `0x${'55'.repeat(32)}` as Hex, s: `0x${'66'.repeat(32)}` as Hex, v: 27 as const },
          rawHex: '0x02' as Hex,
          burnerAddress: BURNER
        };
      });
      let capturedFetchSignal: AbortSignal | undefined;
      const slowFetchMock = jest.fn((_url: string, init?: RequestInit) => {
        capturedFetchSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      });
      const clientPost = buildPerpsExchangeClient({
        apiUrl: 'https://hl.test',
        infoClient: slowBuilderInfoClient,
        signer: makeSigner({ perpsEnsureAgent: fastEnsure, perpsSignUserAction: slowSignUserDelay }),
        storage: storage2,
        fetchImpl: slowFetchMock as unknown as typeof fetch
      });
      const slowPostWd = clientPost.withdraw3('mainnet', ACC, 0, BURNER, BURNER, '10', 'pw');
      await Promise.all([expect(slowPostWd).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      expect(capturedFetchSignal?.aborted).toBe(true);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      let releaseSlowUser!: () => void;
      const clientUserAbort = buildPerpsExchangeClient({
        apiUrl: 'https://hl.test',
        infoClient: slowBuilderInfoClient,
        signer: makeSigner({
          perpsEnsureAgent: fastEnsure,
          perpsSignUserAction: jest.fn<
            ReturnType<PerpsSignerPort['perpsSignUserAction']>,
            Parameters<PerpsSignerPort['perpsSignUserAction']>
          >(
            (_acc, _idx, action) =>
              new Promise(resolve => {
                releaseSlowUser = () =>
                  resolve({
                    action,
                    nonce: 22,
                    signature: { r: `0x${'55'.repeat(32)}` as Hex, s: `0x${'66'.repeat(32)}` as Hex, v: 27 as const },
                    rawHex: '0x02' as Hex,
                    burnerAddress: BURNER
                  });
              })
          )
        }),
        storage: storage2,
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      for (const invoke of [
        () => client2.cancelByCloid(ACC, 0, BURNER, [{ asset: 0, cloid: `0x${'11'.repeat(16)}` }]),
        () => client2.updateLeverage(ACC, 0, BURNER, 0, true, 5),
        () => client2.updateIsolatedMargin(ACC, 0, BURNER, 0, true, 1000)
      ]) {
        const p = invoke();
        await Promise.all([expect(p).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
        releaseSignL1();
        await jest.advanceTimersByTimeAsync(10);
      }
      for (const invoke of [
        () => clientUserAbort.usdClassTransfer('mainnet', ACC, 0, BURNER, '5', true),
        () => clientUserAbort.spotSend('mainnet', ACC, 0, BURNER, AGENT, 'USDC', '5', 'pw'),
        () => clientUserAbort.approveBuilderFee('mainnet', ACC, 0, BURNER, BUILDER, 1)
      ]) {
        const p = invoke();
        await Promise.all([expect(p).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
        releaseSlowUser();
        await jest.advanceTimersByTimeAsync(10);
      }
      expect(fetchMock).not.toHaveBeenCalled();

      // cancelOrders stalling inside perpsSignL1Action halts before POST /exchange.
      const cancelPromise = client2.cancelOrders(ACC, 0, BURNER, [{ asset: 0, oid: 1 }]);
      await Promise.all([expect(cancelPromise).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      releaseSignL1();
      await jest.advanceTimersByTimeAsync(10);
      expect(fetchMock).not.toHaveBeenCalled();

      // placeOrder stalling in perpsSignL1Action skips reconcileByCloids on abort and prevents POST.
      (slowBuilderInfoClient.fetchMaxBuilderFee as jest.Mock).mockResolvedValue(1);
      const signAbortOrder = client2.placeOrder({
        accountPublicKey: ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        orders: [
          {
            asset: 0,
            coin: 'BTC',
            isBuy: true,
            price: '100000',
            size: '0.01',
            reduceOnly: false,
            orderType: { limit: { tif: 'Gtc' } }
          }
        ]
      });
      await Promise.all([expect(signAbortOrder).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      releaseSignL1();
      await jest.advanceTimersByTimeAsync(10);
      expect(slowBuilderInfoClient.fetchFrontendOpenOrders).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();

      // Agent-missing rotation propagates outer timeout into inner perps-agent mutex before retry signing.
      let releaseRotateEnsure!: () => void;
      let signCalls = 0;
      const client3 = buildPerpsExchangeClient({
        apiUrl: 'https://hl.test',
        infoClient: slowBuilderInfoClient,
        signer: makeSigner({
          perpsEnsureAgent: jest.fn(async (_acc, _idx, opts) => {
            if (opts?.forceRotate) {
              return new Promise(resolve => {
                releaseRotateEnsure = () =>
                  resolve({
                    agentAddress: AGENT,
                    approveAgentAction: { type: 'approveAgent' as const, agentAddress: AGENT, nonce: 2 },
                    signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
                    nonce: 2,
                    alreadyApproved: true
                  });
              });
            }
            return {
              agentAddress: AGENT,
              approveAgentAction: { type: 'approveAgent' as const, agentAddress: AGENT, nonce: 1 },
              signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
              nonce: 1,
              alreadyApproved: true
            };
          }),
          perpsSignL1Action: jest.fn(async () => {
            signCalls += 1;
            return {
              signature: { r: `0x${'33'.repeat(32)}` as Hex, s: `0x${'44'.repeat(32)}` as Hex, v: 27 as const },
              nonce: 10,
              rawHex: '0x01' as Hex,
              agentAddress: AGENT
            };
          })
        }),
        storage,
        fetchImpl: jest.fn(async () =>
          jsonRes({ status: 'err', response: 'User or API wallet does not exist' })
        ) as unknown as typeof fetch
      });
      const rotatePromise = client3.cancelOrders(ACC, 0, BURNER, [{ asset: 0, oid: 1 }]);
      await Promise.all([expect(rotatePromise).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      releaseRotateEnsure();
      await jest.advanceTimersByTimeAsync(10);
      expect(signCalls).toBe(1);

      // Late agent-missing response after perps-tx timeout aborts forceRotate ensureAgentApprovedInner before perpsEnsureAgent.
      let releaseLateMissingFetch!: () => void;
      let ensureCalls = 0;
      const client4 = buildPerpsExchangeClient({
        apiUrl: 'https://hl.test',
        infoClient: slowBuilderInfoClient,
        signer: makeSigner({
          perpsEnsureAgent: jest.fn(async (_acc, _idx, opts) => {
            ensureCalls += 1;
            return {
              agentAddress: AGENT,
              approveAgentAction: {
                type: 'approveAgent' as const,
                agentAddress: AGENT,
                nonce: opts?.forceRotate ? 2 : 1
              },
              signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
              nonce: opts?.forceRotate ? 2 : 1,
              alreadyApproved: true
            };
          }),
          perpsSignL1Action: jest.fn(async () => ({
            signature: { r: `0x${'33'.repeat(32)}` as Hex, s: `0x${'44'.repeat(32)}` as Hex, v: 27 as const },
            nonce: 10,
            rawHex: '0x01' as Hex,
            agentAddress: AGENT
          }))
        }),
        storage,
        fetchImpl: jest.fn(
          () =>
            new Promise<Response>(resolve => {
              releaseLateMissingFetch = () =>
                resolve(jsonRes({ status: 'err', response: 'User or API wallet does not exist' }));
            })
        ) as unknown as typeof fetch
      });
      const lateRotatePromise = client4.cancelOrders(ACC, 0, BURNER, [{ asset: 0, oid: 1 }]);
      await Promise.all([
        expect(lateRotatePromise).rejects.toThrow(/timed out/i),
        jest.advanceTimersByTimeAsync(15_050)
      ]);
      releaseLateMissingFetch();
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
      }
      await jest.advanceTimersByTimeAsync(10);
      expect(ensureCalls).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('coalesces concurrent reconcilePendingOrders calls per burner address (case-insensitive) and clears after settling', async () => {
    const storage = createMemoryStorage();
    const cloidA = ('0x' + '12'.repeat(16)) as Hex;
    const cloidB = ('0x' + '34'.repeat(16)) as Hex;
    await storage.set({
      [PERPS_PENDING_CLOIDS_STORAGE_KEY]: [
        {
          cloid: cloidA,
          accountPublicKey: ACC,
          burnerIndex: 0,
          user: BURNER,
          coin: 'BTC',
          submittedAt: Date.now()
        }
      ]
    });

    let frontendOpenOrdersCount = 0;
    let releaseFirstPoll!: () => void;
    let pollRound = 0;
    const fetchMock = jest.fn((url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/info') && body.type === 'frontendOpenOrders') {
        frontendOpenOrdersCount += 1;
        pollRound += 1;
        if (pollRound === 1) {
          return new Promise<Response>(resolve => {
            releaseFirstPoll = () => resolve(jsonRes([{ oid: 10, cloid: cloidA, coin: 'BTC', side: 'B' }]));
          });
        }
        return Promise.resolve(jsonRes([{ oid: 11, cloid: cloidB, coin: 'ETH', side: 'A' }]));
      }
      if (url.endsWith('/info') && body.type === 'userFillsByTime') {
        return Promise.resolve(jsonRes([]));
      }
      return Promise.resolve(jsonRes([]));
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

    const p1 = exchangeClient.reconcilePendingOrders(BURNER);
    const p2 = exchangeClient.reconcilePendingOrders(BURNER.replace('a', 'A') as Address);
    expect(p2).toBe(p1);

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(frontendOpenOrdersCount).toBe(1);

    releaseFirstPoll();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ matched: [cloidA], remaining: 0 });
    expect(r2).toEqual({ matched: [cloidA], remaining: 0 });
    expect(frontendOpenOrdersCount).toBe(1);

    // Subsequent poll after settling is not pinned to the old resolved promise.
    await storage.set({
      [PERPS_PENDING_CLOIDS_STORAGE_KEY]: [
        {
          cloid: cloidB,
          accountPublicKey: ACC,
          burnerIndex: 0,
          user: BURNER,
          coin: 'ETH',
          submittedAt: Date.now()
        }
      ]
    });
    const r3 = await exchangeClient.reconcilePendingOrders(BURNER);
    expect(r3).toEqual({ matched: [cloidB], remaining: 0 });
    expect(frontendOpenOrdersCount).toBe(2);
  });

  it('propagates caller AbortSignal into user actions and classifies pre-dispatch aborts as non-ambiguous UNKNOWN errors', async () => {
    const fetchMock = jest.fn(async () => jsonRes({ status: 'ok', response: { type: 'default' } }));
    const signUserMock = jest.fn<
      ReturnType<PerpsSignerPort['perpsSignUserAction']>,
      Parameters<PerpsSignerPort['perpsSignUserAction']>
    >(async (_acc, _idx, action) => ({
      action,
      nonce: 1,
      signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
      rawHex: '0x01' as Hex,
      burnerAddress: BURNER
    }));
    const client = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient: {
        fetchFrontendOpenOrders: jest.fn(async () => []),
        fetchUserFillsByTime: jest.fn(async () => []),
        fetchMaxBuilderFee: jest.fn(async () => 0)
      } as unknown as ReturnType<typeof buildPerpsInfoClient>,
      signer: makeSigner({ perpsSignUserAction: signUserMock }),
      storage: createMemoryStorage(),
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    for (const runWithSignal of [
      (sig: AbortSignal) => client.usdClassTransfer('mainnet', ACC, 0, BURNER, '5', true, sig),
      (sig: AbortSignal) => client.withdraw3('mainnet', ACC, 0, BURNER, BURNER, '10', undefined, sig),
      (sig: AbortSignal) => client.spotSend('mainnet', ACC, 0, BURNER, AGENT, 'USDC', '5', undefined, sig),
      (sig: AbortSignal) => client.approveBuilderFee('mainnet', ACC, 0, BURNER, BUILDER, 1, sig)
    ]) {
      const controller = new AbortController();
      controller.abort('caller cancelled before sign');
      let caught: unknown;
      try {
        await runWithSignal(controller.signal);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PerpsError);
      expect((caught as PerpsError).code).toBe('UNKNOWN');
      expect((caught as PerpsError).retryable).toBe(false);
      expect(isAmbiguousHyperliquidError(caught)).toBe(false);
      expect(signUserMock).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    }

    // Abort arriving during signing halts before POST /exchange with non-ambiguous UNKNOWN error.
    let resolveDelayedSign!: () => void;
    const delayedClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient: {
        fetchFrontendOpenOrders: jest.fn(async () => []),
        fetchUserFillsByTime: jest.fn(async () => []),
        fetchMaxBuilderFee: jest.fn(async () => 0)
      } as unknown as ReturnType<typeof buildPerpsInfoClient>,
      signer: makeSigner({
        perpsSignUserAction: jest.fn(
          (_acc, _idx, action) =>
            new Promise(resolve => {
              resolveDelayedSign = () =>
                resolve({
                  action,
                  nonce: 2,
                  signature: { r: `0x${'11'.repeat(32)}` as Hex, s: `0x${'22'.repeat(32)}` as Hex, v: 27 as const },
                  rawHex: '0x02' as Hex,
                  burnerAddress: BURNER
                });
            })
        )
      }),
      storage: createMemoryStorage(),
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const duringSignController = new AbortController();
    const pendingSpot = delayedClient.spotSend(
      'mainnet',
      ACC,
      0,
      BURNER,
      AGENT,
      'USDC',
      '5',
      undefined,
      duringSignController.signal
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    duringSignController.abort('aborted while awaiting protector');
    resolveDelayedSign();
    let caughtMidSign: unknown;
    try {
      await pendingSpot;
    } catch (err) {
      caughtMidSign = err;
    }
    expect(caughtMidSign).toBeInstanceOf(PerpsError);
    expect((caughtMidSign as PerpsError).code).toBe('UNKNOWN');
    expect(isAmbiguousHyperliquidError(caughtMidSign)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards mutex AbortSignal into resolveBuilder and reconcileByCloids so stalled /info calls release perps-tx at 15s and skip post-abort clearPendingCloids', async () => {
    jest.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      let maxBuilderFetchCalls = 0;
      let cancelExchangeCalls = 0;
      const infoSignals: Array<AbortSignal | undefined> = [];

      const fetchMock = jest.fn((url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (url.endsWith('/info')) {
          infoSignals.push(init?.signal ?? undefined);
          if (body.type === 'maxBuilderFee') {
            maxBuilderFetchCalls += 1;
          }
          return new Promise<Response>((_resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(new Error('Aborted'));
              return;
            }
            init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
          });
        }
        if (url.endsWith('/exchange')) {
          if (body.action?.type === 'cancel') {
            cancelExchangeCalls += 1;
          }
          return Promise.resolve(jsonRes({ status: 'ok', response: { type: 'default' } }));
        }
        return Promise.resolve(jsonRes([]));
      });

      const infoClient = buildPerpsInfoClient({
        apiUrl: 'https://hl.test',
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      const client = buildPerpsExchangeClient({
        apiUrl: 'https://hl.test',
        infoClient,
        signer: makeSigner(),
        storage,
        fetchImpl: fetchMock as unknown as typeof fetch
      });

      // 1. Stalled fetchMaxBuilderFee aborts at 15s (halting retries before 3rd attempt) and releases perps-tx immediately for cancelOrders.
      const builderOrder = client.placeOrder({
        accountPublicKey: ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        builder: { address: BUILDER, feeBps: 5 },
        orders: [
          {
            asset: 0,
            coin: 'BTC',
            isBuy: true,
            price: '100000',
            size: '0.01',
            reduceOnly: false,
            orderType: { limit: { tif: 'Gtc' } }
          }
        ]
      });
      await Promise.all([expect(builderOrder).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      expect(maxBuilderFetchCalls).toBe(2);
      expect(infoSignals.every(s => s?.aborted)).toBe(true);

      // Subsequent cancelOrders must settle immediately without waiting ~37s for /info retries to drain.
      const cancelPromise = client.cancelOrders(ACC, 0, BURNER, [{ asset: 0, oid: 1 }]);
      await jest.advanceTimersByTimeAsync(20);
      await expect(cancelPromise).resolves.toMatchObject({ status: 'ok' });
      expect(cancelExchangeCalls).toBe(1);

      // 2. Stalled error-path reconcileByCloids after NETWORK error aborts /info at 15s, retains CLOID, and releases lock.
      let frontendCalls = 0;
      let fillsCalls = 0;
      const cloidRec = ('0x' + 'ab'.repeat(16)) as Hex;
      const reconcileFetchMock = jest.fn((url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (url.endsWith('/exchange')) {
          if (body.action?.type === 'approveAgent' || body.action?.type === 'cancel') {
            return Promise.resolve(jsonRes({ status: 'ok', response: { type: 'default' } }));
          }
          return Promise.resolve(jsonRes({ error: 'Server Error' }, 500));
        }
        if (url.endsWith('/info')) {
          if (body.type === 'frontendOpenOrders') frontendCalls += 1;
          if (body.type === 'userFillsByTime') fillsCalls += 1;
          infoSignals.push(init?.signal ?? undefined);
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
          });
        }
        return Promise.resolve(jsonRes([]));
      });
      const reconcileClient = buildPerpsExchangeClient({
        apiUrl: 'https://hl.test',
        infoClient: buildPerpsInfoClient({
          apiUrl: 'https://hl.test',
          fetchImpl: reconcileFetchMock as unknown as typeof fetch
        }),
        signer: makeSigner(),
        storage,
        fetchImpl: reconcileFetchMock as unknown as typeof fetch
      });
      const netFailOrder = reconcileClient.placeOrder({
        accountPublicKey: ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        orders: [
          {
            asset: 0,
            coin: 'BTC',
            isBuy: true,
            price: '100000',
            size: '0.01',
            reduceOnly: false,
            orderType: { limit: { tif: 'Gtc' } },
            cloid: cloidRec
          }
        ]
      });
      await Promise.all([expect(netFailOrder).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      expect(frontendCalls).toBe(2);
      expect(fillsCalls).toBe(2);
      expect(infoSignals.every(s => s?.aborted)).toBe(true);
      const pendingBefore = await storage.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]);
      expect(
        (pendingBefore[PERPS_PENDING_CLOIDS_STORAGE_KEY] as Array<{ cloid: string }>).some(e => e.cloid === cloidRec)
      ).toBe(true);

      const postTimeoutCancel = reconcileClient.cancelOrders(ACC, 0, BURNER, [{ asset: 0, oid: 2 }]);
      await jest.advanceTimersByTimeAsync(20);
      await expect(postTimeoutCancel).resolves.toMatchObject({ status: 'ok' });

      // 3. Post-timeout resolution on success, definitive error, or matched reconcile must NOT clearPendingCloids.
      for (const lateOutcome of ['ok', 'err', 'reconcile-match'] as const) {
        const storageCase = createMemoryStorage();
        const cloidCase = ('0x' +
          (lateOutcome === 'ok' ? 'c1' : lateOutcome === 'err' ? 'c2' : 'c3').repeat(16)) as Hex;
        let releaseLateExchange!: () => void;
        let releaseLateInfo!: () => void;
        const lateFetch = jest.fn((url: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? '{}'));
          if (url.endsWith('/exchange')) {
            if (body.action?.type === 'approveAgent') {
              return Promise.resolve(jsonRes({ status: 'ok', response: { type: 'default' } }));
            }
            return new Promise<Response>(resolve => {
              releaseLateExchange = () => {
                if (lateOutcome === 'ok') {
                  resolve(
                    jsonRes({
                      status: 'ok',
                      response: { type: 'order', data: { statuses: [{ resting: { oid: 9 } }] } }
                    })
                  );
                } else if (lateOutcome === 'err') {
                  resolve(jsonRes({ status: 'err', response: 'Invalid price' }));
                } else {
                  resolve(jsonRes({ error: 'Bad Gateway' }, 502));
                }
              };
            });
          }
          if (url.endsWith('/info') && body.type === 'frontendOpenOrders') {
            return new Promise<Response>(resolve => {
              releaseLateInfo = () => resolve(jsonRes([{ oid: 9, cloid: cloidCase, coin: 'BTC', side: 'B' }]));
            });
          }
          return Promise.resolve(jsonRes([]));
        });
        const lateClient = buildPerpsExchangeClient({
          apiUrl: 'https://hl.test',
          infoClient: buildPerpsInfoClient({
            apiUrl: 'https://hl.test',
            fetchImpl: lateFetch as unknown as typeof fetch
          }),
          signer: makeSigner(),
          storage: storageCase,
          fetchImpl: lateFetch as unknown as typeof fetch
        });
        const lateOrder = lateClient.placeOrder({
          accountPublicKey: ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          orders: [
            {
              asset: 0,
              coin: 'BTC',
              isBuy: true,
              price: '100000',
              size: '0.01',
              reduceOnly: false,
              orderType: { limit: { tif: 'Gtc' } },
              cloid: cloidCase
            }
          ]
        });
        if (lateOutcome === 'reconcile-match') {
          await jest.advanceTimersByTimeAsync(10);
          releaseLateExchange();
        }
        await Promise.all([expect(lateOrder).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
        if (lateOutcome === 'reconcile-match') {
          releaseLateInfo();
        } else {
          releaseLateExchange();
        }
        for (let i = 0; i < 10; i += 1) {
          await Promise.resolve();
        }
        const stored = await storageCase.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]);
        expect(stored[PERPS_PENDING_CLOIDS_STORAGE_KEY]).toHaveLength(1);
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('normalizes pre-fetch user action failures to non-ambiguous UNKNOWN while keeping post-fetch drops as NETWORK', async () => {
    const storage = createMemoryStorage();
    const prevFetch = globalThis.fetch;
    (globalThis as { fetch?: typeof fetch }).fetch = undefined;
    try {
      const noFetchClient = buildPerpsExchangeClient({
        apiUrl: 'https://hl.test',
        infoClient: {
          fetchFrontendOpenOrders: jest.fn(async () => []),
          fetchUserFillsByTime: jest.fn(async () => []),
          fetchMaxBuilderFee: jest.fn(async () => 0)
        } as unknown as ReturnType<typeof buildPerpsInfoClient>,
        signer: makeSigner(),
        storage
      });
      let caughtPreFetch: unknown;
      try {
        await noFetchClient.withdraw3('mainnet', ACC, 0, BURNER, BURNER, '10');
      } catch (err) {
        caughtPreFetch = err;
      }
      expect(caughtPreFetch).toBeInstanceOf(PerpsError);
      expect((caughtPreFetch as PerpsError).code).toBe('UNKNOWN');
      expect((caughtPreFetch as PerpsError).retryable).toBe(false);
      expect(isAmbiguousHyperliquidError(caughtPreFetch)).toBe(false);
    } finally {
      (globalThis as { fetch?: typeof fetch }).fetch = prevFetch;
    }

    const postFetchDrop = jest.fn(async () => {
      throw new Error('network socket hang up');
    });
    const postFetchClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient: {
        fetchFrontendOpenOrders: jest.fn(async () => []),
        fetchUserFillsByTime: jest.fn(async () => []),
        fetchMaxBuilderFee: jest.fn(async () => 0)
      } as unknown as ReturnType<typeof buildPerpsInfoClient>,
      signer: makeSigner(),
      storage,
      fetchImpl: postFetchDrop as unknown as typeof fetch
    });
    let caughtPostFetch: unknown;
    try {
      await postFetchClient.spotSend('mainnet', ACC, 0, BURNER, AGENT, 'USDC', '5');
    } catch (err) {
      caughtPostFetch = err;
    }
    expect(caughtPostFetch).toBeInstanceOf(PerpsError);
    expect((caughtPostFetch as PerpsError).code).toBe('NETWORK');
    expect(isAmbiguousHyperliquidError(caughtPostFetch)).toBe(true);
  });

  it('preserves succeeded legs on partial multi-leg placeOrder batches and aggregates multi-fill CLOIDs in reconcileByCloids', async () => {
    const storage = createMemoryStorage();
    const cloidA = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Hex;
    const cloidB = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Hex;
    const cloidMultiFill = '0xcccccccccccccccccccccccccccccccc' as Hex;
    let pureErrorOrder = false;

    const partialFetch = jest.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/info') && body.type === 'extraAgents') {
        return jsonRes([{ address: AGENT, name: 'miden-perps-0', validUntil: Date.now() + 3_600_000 }]);
      }
      if (url.endsWith('/exchange') && body.action?.type === 'order') {
        if (pureErrorOrder) {
          return jsonRes({
            status: 'ok',
            response: { type: 'order', data: { statuses: [{ error: 'Invalid price' }] } }
          });
        }
        const firstCloid = body.action?.orders?.[0]?.c as Hex;
        if (firstCloid === cloidMultiFill) {
          throw new Error('network drop');
        }
        return jsonRes({
          status: 'ok',
          response: {
            type: 'order',
            data: {
              statuses: [
                { filled: { totalSz: '0.01', avgPx: '95000', oid: 1, cloid: cloidA } },
                { error: 'Reduce only order would increase position.' }
              ]
            }
          }
        });
      }
      if (url.endsWith('/info') && body.type === 'frontendOpenOrders') {
        return jsonRes([]);
      }
      if (url.endsWith('/info') && body.type === 'userFillsByTime') {
        return jsonRes([
          { coin: 'BTC', px: '95000', sz: '0.004', side: 'B', time: Date.now(), cloid: cloidMultiFill },
          { coin: 'BTC', px: '96000', sz: '0.006', side: 'B', time: Date.now(), cloid: cloidMultiFill }
        ]);
      }
      return jsonRes([]);
    });

    const client = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient: buildPerpsInfoClient({
        apiUrl: 'https://hl.test',
        fetchImpl: partialFetch as unknown as typeof fetch
      }),
      signer: makeSigner(),
      storage,
      fetchImpl: partialFetch as unknown as typeof fetch
    });

    const partialRes = await client.placeOrder({
      accountPublicKey: ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      grouping: 'normalTpsl',
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: true,
          price: '96000',
          size: '0.01',
          reduceOnly: false,
          orderType: { limit: { tif: 'FrontendMarket' } },
          cloid: cloidA
        },
        {
          asset: 0,
          coin: 'BTC',
          isBuy: false,
          price: '99000',
          size: '0.01',
          reduceOnly: true,
          orderType: { trigger: { isMarket: true, triggerPx: '99000', tpsl: 'tp' } },
          cloid: cloidB
        }
      ]
    });

    expect(partialRes.ok).toBe(true);
    expect(partialRes.reconciled).toBe(false);
    expect(partialRes.statuses).toHaveLength(2);
    expect(partialRes.statuses[0]?.filled?.oid).toBe(1);
    expect((partialRes as { partialErrors?: Array<{ index: number; error: string }> }).partialErrors).toEqual([
      { index: 1, error: 'Reduce only order would increase position.' }
    ]);
    const storedAfterPartial = await storage.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]);
    expect(storedAfterPartial[PERPS_PENDING_CLOIDS_STORAGE_KEY]).toBeUndefined();

    const multiFillRes = await client.placeOrder({
      accountPublicKey: ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: true,
          price: '96000',
          size: '0.01',
          reduceOnly: false,
          orderType: { limit: { tif: 'FrontendMarket' } },
          cloid: cloidMultiFill
        }
      ]
    });
    expect(multiFillRes.reconciled).toBe(true);
    expect(multiFillRes.statuses[0]?.filled).toMatchObject({
      totalSz: '0.01',
      avgPx: '95600',
      cloid: cloidMultiFill
    });

    // Pure-error batch with zero succeeded legs still rejects with typed PerpsError.
    pureErrorOrder = true;
    await expect(
      client.placeOrder({
        accountPublicKey: ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        orders: [
          {
            asset: 0,
            coin: 'BTC',
            isBuy: true,
            price: '96000',
            size: '0.01',
            reduceOnly: false,
            orderType: { limit: { tif: 'FrontendMarket' } }
          }
        ]
      })
    ).rejects.toThrow(PerpsError);
  });

  it('accepts alreadyApproved:true without approveAgent fields and rejects alreadyApproved:false missing approveAgent payload', async () => {
    const storage = createMemoryStorage();
    const fetchMock = jest.fn(async () => jsonRes({ status: 'ok', response: { type: 'default' } }));
    const infoClient = buildPerpsInfoClient({
      apiUrl: 'https://hl.test',
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    const fastSigner = makeSigner({
      perpsEnsureAgent: jest.fn(async () => ({
        agentAddress: AGENT,
        alreadyApproved: true
      }))
    });
    const fastClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient,
      signer: fastSigner,
      fetchImpl: fetchMock as unknown as typeof fetch,
      storage
    });
    await expect(fastClient.ensureAgentApproved(ACC, 0)).resolves.toBe(AGENT);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fastSigner.perpsMarkAgentApproved).not.toHaveBeenCalled();

    const malformedSigner = makeSigner({
      perpsEnsureAgent: jest.fn(async () => ({
        agentAddress: AGENT,
        alreadyApproved: false
      }))
    });
    const malformedClient = buildPerpsExchangeClient({
      apiUrl: 'https://hl.test',
      infoClient,
      signer: malformedSigner,
      fetchImpl: fetchMock as unknown as typeof fetch,
      storage
    });
    await expect(malformedClient.ensureAgentApproved(ACC, 0)).rejects.toThrow('Missing approveAgent payload');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
