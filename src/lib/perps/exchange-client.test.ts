import type { Address, Hex } from 'viem';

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
});
