import { privateKeyToAccount } from 'viem/accounts';

import {
  hashPerpsL1Action,
  signPerpsUserActionTypedData,
  signatureToHyperliquidWire,
  type HyperliquidUserActionPayload
} from 'lib/miden/perps-key/hyperliquid-digest';
import {
  buildApproveBuilderFeeAction,
  buildCancelAction,
  buildOrderAction,
  buildOrderWire,
  buildSpotSendAction,
  buildUsdClassTransferAction,
  buildWithdraw3Action
} from 'lib/perps/canonicalize';
import { encodeOutcome, outcomeAssetId, outcomeBalanceCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';

import { MockHip4Exchange } from './mock-hip4-exchange';

const MASTER_PK = '0x1111111111111111111111111111111111111111111111111111111111111111' as const;
const AGENT_PK = '0x2222222222222222222222222222222222222222222222222222222222222222' as const;

const masterAccount = privateKeyToAccount(MASTER_PK);
const agentAccount = privateKeyToAccount(AGENT_PK);

async function signL1(exchange: MockHip4Exchange, action: unknown, nonce: number) {
  const { typedData } = hashPerpsL1Action(exchange.network, action, nonce);
  const sigHex = await agentAccount.signTypedData(typedData);
  return signatureToHyperliquidWire(sigHex);
}

async function signUser(exchange: MockHip4Exchange, action: HyperliquidUserActionPayload) {
  const sigHex = await signPerpsUserActionTypedData(masterAccount, exchange.network, action);
  return signatureToHyperliquidWire(sigHex);
}

describe('MockHip4Exchange', () => {
  it('publishes bounded books and reports partial and losing-side settlements', async () => {
    const exchange = new MockHip4Exchange();
    const broadcast = jest.fn();
    exchange.setBroadcastHook(broadcast);
    const coin = '#1010';
    expect(await exchange.handleInfo({ type: 'settledOutcome', outcome: 101 })).toBeNull();

    exchange.setOutcomeMidPrice(101, '0.01');
    expect(broadcast).toHaveBeenLastCalledWith(
      'l2Book',
      expect.objectContaining({ coin, levels: [[], expect.arrayContaining([expect.objectContaining({ px: '0.02' })])] })
    );
    exchange.setOutcomeMidPrice(101, '0.99');
    expect(broadcast).toHaveBeenLastCalledWith(
      'l2Book',
      expect.objectContaining({ coin, levels: [expect.arrayContaining([expect.objectContaining({ px: '0.98' })]), []] })
    );

    exchange.settleOutcome(101, 0.25);
    expect(await exchange.handleInfo({ type: 'settledOutcome', outcome: 101 })).toMatchObject({
      settledPx: ['0.25', '0.75'],
      winningSide: undefined
    });
    exchange.settleOutcome(101, -0.1);
    expect(await exchange.handleInfo({ type: 'settledOutcome', outcome: 101 })).toMatchObject({
      settledPx: ['0', '1'],
      winningSide: 1
    });
    exchange.reset();
    expect(await exchange.handleInfo({ type: 'settledOutcome', outcome: 101 })).toBeNull();
  });

  it('accumulates share cost across credits and clears the account on reset', async () => {
    const exchange = new MockHip4Exchange();
    const user = masterAccount.address;
    expect(() => exchange.creditSpotUsdc(user, '0')).toThrow('Spot credit must be positive');
    expect(() => exchange.creditPerpUsdc(user, '-1')).toThrow('Perp credit must be positive');
    expect(() => exchange.creditShares(user, 101, 1, '0')).toThrow('Share credit must be positive');
    expect(await exchange.handleInfo({ type: 'userRole', user })).toEqual({ role: 'missing' });

    exchange.creditShares(user, 101, 1, '2', '0.25');
    exchange.creditShares(user, 101, 1, '3', '0.50');
    expect(await exchange.handleInfo({ type: 'spotClearinghouseState', user })).toEqual({
      balances: [
        { coin: 'USDC', token: 0, total: '0', hold: '0' },
        { coin: outcomeBalanceCoin(encodeOutcome(101, 1)), token: 1, total: '5', hold: '0', entryNtl: '2' }
      ]
    });
    expect(await exchange.handleInfo({ type: 'userRole', user })).toEqual({ role: 'user' });
    exchange.reset();
    expect(await exchange.handleInfo({ type: 'spotClearinghouseState', user })).toEqual({
      balances: [{ coin: 'USDC', token: 0, total: '0', hold: '0' }]
    });
    expect(await exchange.handleInfo({ type: 'userRole', user })).toEqual({ role: 'missing' });
  });

  it('serves outcomeMeta, outcomeTemplates, spotMetaAndAssetCtxs, l2Book, candles, and settledOutcome', async () => {
    const exchange = new MockHip4Exchange('testnet');
    const meta = (await exchange.handleInfo({ type: 'outcomeMeta' })) as { outcomes: Array<{ outcome: number }> };
    expect(meta.outcomes.map(o => o.outcome)).toEqual(expect.arrayContaining([101, 102, 103, 104, 105, 106]));

    const spot = (await exchange.handleInfo({ type: 'spotMetaAndAssetCtxs' })) as [unknown, unknown[]];
    expect(spot[1].length).toBeGreaterThanOrEqual(5);

    const book = (await exchange.handleInfo({ type: 'l2Book', coin: '#1010' })) as { levels: [unknown[], unknown[]] };
    expect(book.levels[0].length).toBeGreaterThan(0);
    expect(book.levels[1].length).toBeGreaterThan(0);

    const settled = (await exchange.handleInfo({ type: 'settledOutcome', outcome: 104 })) as {
      winningSide: number;
      settledPx: [string, string];
    };
    expect(settled.winningSide).toBe(0);
    expect(settled.settledPx).toEqual(['1', '0']);
  });

  it('executes HIP-4 buy, resting limit + cancel, sell, usdClassTransfer, and withdraw3 with real signature checks', async () => {
    const exchange = new MockHip4Exchange('testnet');
    exchange.creditSpotUsdc(masterAccount.address, '100');

    // Approve agent
    const approveAction = {
      type: 'approveAgent' as const,
      hyperliquidChain: 'Testnet' as const,
      signatureChainId: '0x66eee' as const,
      agentAddress: agentAccount.address,
      agentName: 'Bread',
      nonce: 1000
    };
    const approveSig = await signUser(exchange, approveAction);
    const approveRes = (await exchange.handleExchange({
      action: approveAction as unknown as Record<string, unknown>,
      nonce: 1000,
      signature: approveSig
    })) as { status: string };
    expect(approveRes.status).toBe('ok');

    // Buy 50 Yes shares on outcome 101 at market cap 0.70 (fills at 0.64 -> costs $32.00)
    const enc = encodeOutcome(101, 0);
    const buyAction = buildOrderAction({
      orders: [
        buildOrderWire({
          asset: outcomeAssetId(enc),
          isBuy: true,
          price: '0.7',
          size: '50',
          reduceOnly: false,
          orderType: { limit: { tif: 'Ioc' } }
        })
      ],
      grouping: 'na'
    });
    const buyRes = (await exchange.handleExchange({
      action: buyAction as unknown as Record<string, unknown>,
      nonce: 1,
      signature: await signL1(exchange, buyAction, 1)
    })) as { status: string; response: { data: { statuses: Array<{ filled?: { totalSz: string } }> } } };
    expect(buyRes.status).toBe('ok');
    expect(buyRes.response.data.statuses[0]?.filled?.totalSz).toBe('50');

    const spotState = (await exchange.handleInfo({
      type: 'spotClearinghouseState',
      user: masterAccount.address
    })) as { balances: Array<{ coin: string; total: string }> };
    expect(spotState.balances.find(b => b.coin === 'USDC')?.total).toBe('68');
    expect(spotState.balances.find(b => b.coin === '+1010')?.total).toBe('50');

    // Sell 20 shares back -> credits 20 * 0.64 = $12.80 USDC, leaving 30 shares and $80.80 USDC
    const sellAction = buildOrderAction({
      orders: [
        buildOrderWire({
          asset: outcomeAssetId(enc),
          isBuy: false,
          price: '0.6',
          size: '20',
          reduceOnly: false,
          orderType: { limit: { tif: 'Ioc' } }
        })
      ],
      grouping: 'na'
    });
    const sellRes = (await exchange.handleExchange({
      action: sellAction as unknown as Record<string, unknown>,
      nonce: 2,
      signature: await signL1(exchange, sellAction, 2)
    })) as { status: string };
    expect(sellRes.status).toBe('ok');

    const afterSell = (await exchange.handleInfo({
      type: 'spotClearinghouseState',
      user: masterAccount.address
    })) as { balances: Array<{ coin: string; total: string }> };
    expect(afterSell.balances.find(b => b.coin === 'USDC')?.total).toBe('80.8');
    expect(afterSell.balances.find(b => b.coin === '+1010')?.total).toBe('30');

    // Sweep 20 USDC Spot -> Perp and withdraw3
    const sweepAction = buildUsdClassTransferAction('testnet', '20', true, 1001);
    const sweepRes = (await exchange.handleExchange({
      action: sweepAction as unknown as Record<string, unknown>,
      nonce: 1001,
      signature: await signUser(exchange, sweepAction)
    })) as { status: string };
    expect(sweepRes.status).toBe('ok');

    const wdAction = buildWithdraw3Action('testnet', masterAccount.address, '10', 1002);
    const wdRes = (await exchange.handleExchange({
      action: wdAction as unknown as Record<string, unknown>,
      nonce: 1002,
      signature: await signUser(exchange, wdAction)
    })) as { status: string };
    expect(wdRes.status).toBe('ok');
    expect(exchange.withdrawals).toHaveLength(1);
    expect(exchange.withdrawals[0]?.grossAmount).toBe('10');

    // Exercises Perp -> Spot transfer, spotSend, builder fee approval, resting buy & cancel holding release
    const toSpot = buildUsdClassTransferAction('testnet', '5', false, 1003);
    expect(
      (
        (await exchange.handleExchange({
          action: toSpot as unknown as Record<string, unknown>,
          nonce: 1003,
          signature: await signUser(exchange, toSpot)
        })) as { status: string }
      ).status
    ).toBe('ok');

    const destAddr = '0x3333333333333333333333333333333333333333' as const;
    const spotSendAction = buildSpotSendAction('testnet', destAddr, 'USDC:0x6d1e', '5', 1004);
    expect(
      (
        (await exchange.handleExchange({
          action: spotSendAction as unknown as Record<string, unknown>,
          nonce: 1004,
          signature: await signUser(exchange, spotSendAction)
        })) as { status: string }
      ).status
    ).toBe('ok');

    const builderAct = buildApproveBuilderFeeAction('testnet', destAddr, 1, 1005);
    expect(
      (
        (await exchange.handleExchange({
          action: builderAct as unknown as Record<string, unknown>,
          nonce: 1005,
          signature: await signUser(exchange, builderAct)
        })) as { status: string }
      ).status
    ).toBe('ok');

    const maxFee = await exchange.handleInfo({
      type: 'maxBuilderFee',
      user: masterAccount.address,
      builder: destAddr
    });
    expect(maxFee).toBe(10);

    // Resting buy + resting sell + cancel both + unknown oid error
    const restingBuy = buildOrderAction({
      orders: [
        buildOrderWire({
          asset: outcomeAssetId(enc),
          isBuy: true,
          price: '0.4',
          size: '30',
          reduceOnly: false,
          orderType: { limit: { tif: 'Gtc' } },
          cloid: `0x${'ab'.repeat(16)}`
        }),
        buildOrderWire({
          asset: outcomeAssetId(enc),
          isBuy: false,
          price: '0.9',
          size: '10',
          reduceOnly: false,
          orderType: { limit: { tif: 'Gtc' } }
        })
      ],
      grouping: 'na'
    });
    const restRes = (await exchange.handleExchange({
      action: restingBuy as unknown as Record<string, unknown>,
      nonce: 3,
      signature: await signL1(exchange, restingBuy, 3)
    })) as { response: { data: { statuses: Array<{ resting?: { oid: number } }> } } };
    const oidBuy = restRes.response.data.statuses[0]!.resting!.oid;
    const oidSell = restRes.response.data.statuses[1]!.resting!.oid;

    const open = (await exchange.handleInfo({
      type: 'frontendOpenOrders',
      user: masterAccount.address
    })) as Array<{ oid: number }>;
    expect(open).toHaveLength(2);

    const cancelAct = buildCancelAction([
      { asset: outcomeAssetId(enc), oid: oidBuy },
      { asset: outcomeAssetId(enc), oid: oidSell },
      { asset: outcomeAssetId(enc), oid: 999999 }
    ]);
    const cancelRes = (await exchange.handleExchange({
      action: cancelAct as unknown as Record<string, unknown>,
      nonce: 4,
      signature: await signL1(exchange, cancelAct, 4)
    })) as { response: { data: { statuses: Array<unknown> } } };
    expect(cancelRes.response.data.statuses[0]).toBe('success');
    expect(cancelRes.response.data.statuses[2]).toEqual({
      error: 'Order was never placed, already canceled, or filled'
    });
  });

  it('exercises mock info routes, order/transfer validation failures, and fault injection', async () => {
    const exchange = new MockHip4Exchange('testnet');
    expect(await exchange.handleInfo({ type: 'outcomeTemplates' })).toBeInstanceOf(Array);
    expect(await exchange.handleInfo({ type: 'l2Book', coin: '#1011' })).toHaveProperty('levels');
    expect(await exchange.handleInfo({ type: 'l2Book', coin: '#99990' })).toHaveProperty('levels');
    const candlesKnown = (await exchange.handleInfo({
      type: 'candleSnapshot',
      req: { coin: '#1010', interval: '1h', startTime: 1_000, endTime: 100_000_000 }
    })) as Array<{ s: string; i: string; t: number; o: string; c: string; h: string; l: string }>;
    expect(candlesKnown.length).toBe(16);
    expect(candlesKnown[0]).toMatchObject({ s: '#1010', i: '1h' });
    expect(Number(candlesKnown[0]!.h)).toBeGreaterThanOrEqual(Number(candlesKnown[0]!.l));
    const candlesUnknown = (await exchange.handleInfo({
      type: 'candleSnapshot',
      req: { coin: '#99990', interval: '4h', startTime: 1_000, endTime: 100_000_000 }
    })) as Array<{ s: string; i: string; c: string }>;
    expect(candlesUnknown.length).toBe(16);
    expect(candlesUnknown[0]).toMatchObject({ s: '#99990', i: '4h' });
    expect(Number(candlesUnknown[candlesUnknown.length - 1]!.c)).toBeCloseTo(0.5, 2);
    expect(await exchange.handleInfo({ type: 'clearinghouseState', user: masterAccount.address })).toHaveProperty(
      'withdrawable',
      '0'
    );
    expect(await exchange.handleInfo({ type: 'userFillsByTime', user: masterAccount.address })).toEqual([]);
    expect(await exchange.handleInfo({ type: 'userNonFundingLedgerUpdates', user: masterAccount.address })).toEqual([]);
    expect(await exchange.handleInfo({ type: 'userRole', user: masterAccount.address })).toEqual({ role: 'missing' });
    expect(await exchange.handleInfo({ type: 'unknownType' })).toEqual({});

    // rejectNextWith fault injection
    exchange.faults.rejectNextWith = 'rate limited';
    expect(
      await exchange.handleExchange({
        action: { type: 'noop' },
        nonce: 1,
        signature: wireSigZeros()
      })
    ).toEqual({ status: 'err', response: 'rate limited' });

    // Unactivated account error on approveAgent & user action
    const approveAction = {
      type: 'approveAgent' as const,
      hyperliquidChain: 'Testnet' as const,
      signatureChainId: '0x66eee' as const,
      agentAddress: agentAccount.address,
      agentName: 'Bread',
      nonce: 2000
    };
    const approveFail = (await exchange.handleExchange({
      action: approveAction as unknown as Record<string, unknown>,
      nonce: 2000,
      signature: await signUser(exchange, approveAction)
    })) as { status: string; response: string };
    expect(approveFail.status).toBe('err');

    const badTransfer = buildUsdClassTransferAction('testnet', '10', true, 2001);
    const badTransferRes = (await exchange.handleExchange({
      action: badTransfer as unknown as Record<string, unknown>,
      nonce: 2001,
      signature: await signUser(exchange, badTransfer)
    })) as { status: string };
    expect(badTransferRes.status).toBe('err');

    // Activate & test insufficient errors + expireAgentsOnce + insufficient IOC/shares
    exchange.creditSpotUsdc(masterAccount.address, '25');
    expect(await exchange.handleInfo({ type: 'userRole', user: masterAccount.address })).toEqual({ role: 'user' });
    expect(
      (
        (await exchange.handleExchange({
          action: approveAction as unknown as Record<string, unknown>,
          nonce: 2002,
          signature: await signUser(exchange, approveAction)
        })) as { status: string }
      ).status
    ).toBe('ok');

    const tooMuchTransfer = buildUsdClassTransferAction('testnet', '500', true, 2003);
    expect(
      (
        (await exchange.handleExchange({
          action: tooMuchTransfer as unknown as Record<string, unknown>,
          nonce: 2003,
          signature: await signUser(exchange, tooMuchTransfer)
        })) as { status: string }
      ).status
    ).toBe('err');

    const tooSmallWd = buildWithdraw3Action('testnet', masterAccount.address, '1', 2004);
    expect(
      (
        (await exchange.handleExchange({
          action: tooSmallWd as unknown as Record<string, unknown>,
          nonce: 2004,
          signature: await signUser(exchange, tooSmallWd)
        })) as { status: string }
      ).status
    ).toBe('err');

    const enc = encodeOutcome(101, 0);
    // Insufficient shares sell + IOC unmatched + expireAgentsOnce
    const errOrder = buildOrderAction({
      orders: [
        buildOrderWire({
          asset: outcomeAssetId(enc),
          isBuy: false,
          price: '0.5',
          size: '50',
          reduceOnly: false,
          orderType: { limit: { tif: 'Ioc' } }
        }),
        buildOrderWire({
          asset: outcomeAssetId(enc),
          isBuy: true,
          price: '0.9',
          size: '100',
          reduceOnly: false,
          orderType: { limit: { tif: 'Ioc' } }
        }),
        buildOrderWire({
          asset: outcomeAssetId(encodeOutcome(102, 0)),
          isBuy: false,
          price: '0.5',
          size: '10',
          reduceOnly: false,
          orderType: { limit: { tif: 'Gtc' } }
        })
      ],
      grouping: 'na'
    });
    const errOrderRes = (await exchange.handleExchange({
      action: errOrder as unknown as Record<string, unknown>,
      nonce: 1,
      signature: await signL1(exchange, errOrder, 1)
    })) as { response: { data: { statuses: Array<{ error?: string }> } } };
    expect(errOrderRes.response.data.statuses).toHaveLength(3);
    expect(errOrderRes.response.data.statuses).toEqual([
      { error: expect.any(String) },
      { error: expect.any(String) },
      { error: expect.any(String) }
    ]);

    exchange.faults.expireAgentsOnce = true;
    const expRes = (await exchange.handleExchange({
      action: errOrder as unknown as Record<string, unknown>,
      nonce: 2,
      signature: await signL1(exchange, errOrder, 2)
    })) as { status: string; response: string };
    expect(expRes.status).toBe('err');
    expect(expRes.response).toContain('API Wallet');
  });
});

function wireSigZeros() {
  return { r: `0x${'00'.repeat(32)}` as `0x${string}`, s: `0x${'00'.repeat(32)}` as `0x${string}`, v: 27 };
}
